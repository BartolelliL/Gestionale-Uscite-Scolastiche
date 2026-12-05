import { CONFIG } from '../../config.js';
import {
  createDocumentSignedUrl,
  deleteDocumentUpload,
  getAdminEventDetail,
  getAdminStorageSummary,
  listAdminEvents,
  listMembers,
  reviewDocumentUpload,
  saveEvent,
  setEventArchived,
  updatePaymentStatusByAdmin,
} from '../api.js';
import {
  buildEventPaymentsCsv,
  buildPaymentsCsvFilename,
  triggerCsvDownload,
} from '../csv.js';
import { navigate } from '../router.js';
import {
  closeModal,
  createCopyButton,
  openExternalUrlWithFallback,
  openModal,
  renderDeadlineBadge,
  renderErrorBanner,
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
  formatIban,
  isBackendUnavailableError,
} from '../utils.js';

const PAYMENT_METHOD_LABELS = {
  paypal: 'PayPal',
  iban: 'IBAN',
  physical: 'Physical',
};

const PAYMENT_STATUS_META = {
  paid: { label: 'Paid', variant: 'success' },
  pending: { label: 'Pending', variant: 'warning' },
  to_pay: { label: 'To pay', variant: 'neutral' },
};

function renderPaymentSummaryBadge(ev) {
  if (!ev?.payment_enabled) {
    return statusBadge('Payment: None', 'neutral');
  }
  const methodLabel = PAYMENT_METHOD_LABELS[ev.payment_method] || 'Payment';
  const amountLabel = formatCents(ev.payment_amount_cents, ev.payment_currency);
  return statusBadge(`${methodLabel} · ${amountLabel}`, 'info');
}

function toDateTimeLocalValue(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (num) => String(num).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function fromDateTimeLocalValue(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return text;
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] || 0),
  );
  if (Number.isNaN(date.getTime())) return text;
  return date.toISOString();
}

function formatCentsForInput(cents) {
  if (!Number.isInteger(cents) || cents <= 0) return '';
  return (cents / 100).toFixed(2);
}

function pluralize(count, singular, plural = `${singular}s`) {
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
        quotaBadge = statusBadge(`${percentText}% full — near 1.00 GB limit`, 'danger');
      } else if (ratio > 0.8) {
        progressClass = 'progress-warning';
        quotaBadge = statusBadge(`${percentText}% full — above 80%`, 'warning');
      } else if (!loading) {
        quotaBadge = statusBadge(`${percentText}% used`, 'neutral');
      }
    }

    const progressEl = el('progress', {
      className: progressClass,
      max: String(quotaBytes),
      value: clampedBytes,
      ariaLabel: 'Storage usage out of 1 GB',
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
          el('h2', { className: 'card-title', textContent: 'Storage Usage' }),
          quotaBadge,
        ),
        progressEl,
        el(
          'div',
          { className: 'row-between small muted' },
          el('span', {
            textContent: loading
              ? 'Loading storage usage...'
              : isUnavailable
                ? 'Storage usage unavailable'
                : `${pluralize(fileCount, 'uploaded file')}`,
          }),
          el('span', {
            textContent: loading || isUnavailable
              ? '— / 1.00 GB'
              : `${formatBytes(totalBytes)} / 1.00 GB`,
          }),
        ),
      ),
    );
  };

  const handleArchiveToggle = async (ev, button) => {
    const nextArchived = !ev.is_archived;
    button.disabled = true;
    button.textContent = nextArchived ? 'Archiving...' : 'Unarchiving...';

    try {
      await setEventArchived(ev.id, nextArchived);
      showToast(
        nextArchived ? `"${ev.title}" archived.` : `"${ev.title}" restored to active.`,
        'success',
      );
      await loadDashboard();
    } catch (err) {
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = ev.is_archived ? 'Unarchive' : 'Archive';
      }
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(loadDashboard));
      } else {
        showToast(err?.message || 'Could not update event archive status.', 'danger');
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
        { className: 'tabs', role: 'tablist', ariaLabel: 'Event status filter' },
        el('button', {
          type: 'button',
          role: 'tab',
          ariaSelected: activeTab === 'active' ? 'true' : 'false',
          className: `tab${activeTab === 'active' ? ' active' : ''}`,
          textContent: `Active (${activeEvents.length})`,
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
          textContent: `Archived (${archivedEvents.length})`,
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
        el('div', { className: 'empty-state', textContent: 'Loading events...' }),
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
              ? 'No active events yet. Click "+ Create Event" to set up your first event.'
              : 'No archived events.',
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
        textContent: ev.is_archived ? 'Unarchive' : 'Archive',
        onClick: () => handleArchiveToggle(ev, archiveBtn),
      });

      const pills = [
        statusBadge(pluralize(ev.assignedCount, 'member'), 'neutral'),
        ev.reqCount === 0
          ? statusBadge('Docs: None', 'neutral')
          : statusBadge(
              `Docs: ${ev.uploadsCount} uploaded (${ev.requiredCount}/${ev.reqCount} required)`,
              'info',
            ),
      ];

      if (ev.pendingReviewCount > 0) {
        pills.push(statusBadge(`${ev.pendingReviewCount} pending review`, 'warning'));
      }

      if (ev.payment_enabled) {
        const paymentVariant =
          ev.unpaidCount === 0 && ev.paidCount > 0 ? 'success' : 'neutral';
        pills.push(
          statusBadge(
            `Payments: ${ev.paidCount} paid · ${ev.unpaidCount} unpaid`,
            paymentVariant,
          ),
        );
        if (ev.pendingPaymentCount > 0) {
          pills.push(statusBadge(`${ev.pendingPaymentCount} awaiting confirm`, 'warning'));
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
                ev.is_archived ? statusBadge('Archived', 'neutral') : null,
                renderDeadlineBadge(ev.deadline),
                renderPaymentSummaryBadge(ev),
              ),
              el('p', {
                className: 'muted small event-deadline-line',
                textContent: `Deadline: ${formatDateTime(ev.deadline)}`,
              }),
            ),
            el(
              'div',
              { className: 'row-wrap event-actions' },
              el('a', {
                href: `#/admin/events/${encodedId}`,
                className: 'btn btn-primary btn-sm',
                textContent: 'Open Event',
              }),
              el('a', {
                href: `#/admin/events/${encodedId}/edit`,
                className: 'btn btn-secondary btn-sm',
                textContent: 'Edit',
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
        setStatus(renderErrorBanner(err?.message || 'Unable to load events.', loadDashboard));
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
        el('h1', { className: 'page-title', textContent: 'Events' }),
        el('p', {
          className: 'muted small',
          textContent: 'Create events, assign documents, and track member payments.',
        }),
      ),
      el('a', {
        href: '#/admin/events/new',
        className: 'btn btn-primary',
        textContent: '+ Create Event',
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
        el('h2', { className: 'card-title', textContent: 'Event Directory' }),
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

    const clearErrors = () => {
      summaryError.classList.add('hidden');
      summaryError.textContent = '';
      for (const slot of Object.values(fieldErrors)) {
        slot.classList.add('hidden');
        slot.textContent = '';
      }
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
    };

    // Basic fields
    const titleInput = el('input', {
      id: 'event-title',
      name: 'title',
      type: 'text',
      className: 'input',
      maxLength: 160,
      placeholder: 'e.g. Spring Training Camp',
      value: event?.title || '',
      required: true,
    });

    const descriptionInput = el('textarea', {
      id: 'event-description',
      name: 'description',
      className: 'textarea',
      maxLength: 4000,
      placeholder: 'Optional instructions, location, or notes for members...',
      value: event?.description || '',
    });

    const deadlineInput = el('input', {
      id: 'event-deadline',
      name: 'deadline',
      type: 'datetime-local',
      className: 'input',
      value: event?.deadline ? toDateTimeLocalValue(event.deadline) : '',
      required: true,
    });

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
          textContent: 'No active members available yet. Add members from the Members tab first.',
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
            statusBadge('Archived', 'neutral'),
          ),
        );
      }
    }

    // Document requirements builder
    const reqListSlot = el('div', { className: 'stack-sm' });
    const reqEmptySlot = el('p', {
      className: 'muted small',
      textContent: 'No document requirements added yet.',
    });
    const reqDeleteWarning = el('p', {
      className: 'muted small hidden',
      textContent:
        'Removing an existing document requirement will permanently delete any member uploads attached to it when saved.',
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
          placeholder: 'Document name (e.g. Signed waiver)',
          value: initial.name || '',
        }),
        requiredSelect: el(
          'select',
          { className: 'select', ariaLabel: 'Requirement level' },
          el('option', {
            value: 'true',
            textContent: 'Must-have',
            selected: initial.is_required !== false,
          }),
          el('option', {
            value: 'false',
            textContent: 'Optional',
            selected: initial.is_required === false,
          }),
        ),
        rowEl: null,
      };

      const removeBtn = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        textContent: 'Remove',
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
        textContent: 'None (no payment required)',
        selected: initialMethod === 'none',
      }),
      el('option', {
        value: 'paypal',
        textContent: 'PayPal (PayPal.me)',
        selected: initialMethod === 'paypal',
      }),
      el('option', {
        value: 'iban',
        textContent: 'Bank Transfer (IBAN)',
        selected: initialMethod === 'iban',
      }),
      el('option', {
        value: 'physical',
        textContent: 'Physical / Cash',
        selected: initialMethod === 'physical',
      }),
    );

    const amountInput = el('input', {
      id: 'event-payment-amount',
      name: 'amount',
      type: 'text',
      inputmode: 'decimal',
      className: 'input',
      placeholder: '25.00',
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
      maxLength: 64,
      placeholder: 'yourhandle',
      value: event?.payment_paypal_handle || '',
    });

    const ibanHolderInput = el('input', {
      id: 'event-iban-holder',
      name: 'iban_holder',
      type: 'text',
      className: 'input',
      maxLength: 140,
      placeholder: 'Association / Treasurer Name',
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
      placeholder: 'Optional (e.g. SPRING2026)',
      value: event?.payment_reference_prefix || '',
    });

    const amountCurrencyGroup = el(
      'div',
      { className: 'grid grid-2' },
      el(
        'div',
        { className: 'field' },
        el('label', { className: 'field-label', for: 'event-payment-amount', textContent: 'Amount' }),
        amountInput,
        makeErrorSlot('amount'),
      ),
      el(
        'div',
        { className: 'field' },
        el('label', {
          className: 'field-label',
          for: 'event-payment-currency',
          textContent: 'Currency (3-letter code)',
        }),
        currencyInput,
        makeErrorSlot('currency'),
      ),
    );

    const paypalGroup = el(
      'div',
      { className: 'field' },
      el('label', {
        className: 'field-label',
        for: 'event-paypal-handle',
        textContent: 'PayPal.me handle',
      }),
      paypalInput,
      el('span', {
        className: 'field-hint',
        textContent: 'Used to generate paypal.me/<handle>/<amount><currency> payment links.',
      }),
      makeErrorSlot('paypalHandle'),
    );

    const ibanGroup = el(
      'div',
      { className: 'stack' },
      el(
        'div',
        { className: 'field' },
        el('label', {
          className: 'field-label',
          for: 'event-iban-holder',
          textContent: 'Account holder name',
        }),
        ibanHolderInput,
        makeErrorSlot('ibanHolder'),
      ),
      el(
        'div',
        { className: 'field' },
        el('label', { className: 'field-label', for: 'event-iban', textContent: 'IBAN' }),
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
        textContent: 'Payment reference prefix (optional)',
      }),
      referencePrefixInput,
      el('span', {
        className: 'field-hint',
        textContent: 'Optional prefix shown in member payment reference instructions (max 80 chars).',
      }),
      makeErrorSlot('paymentReferencePrefix'),
    );

    const syncPaymentVisibility = () => {
      const method = paymentMethodSelect.value;
      const enabled = method !== 'none';
      amountCurrencyGroup.classList.toggle('hidden', !enabled);
      paypalGroup.classList.toggle('hidden', method !== 'paypal');
      ibanGroup.classList.toggle('hidden', method !== 'iban');
      refPrefixGroup.classList.toggle('hidden', method !== 'paypal' && method !== 'iban');
    };

    paymentMethodSelect.addEventListener('change', syncPaymentVisibility);
    syncPaymentVisibility();

    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary',
      textContent: isEdit ? 'Save Changes' : 'Create Event',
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
            deadline: fromDateTimeLocalValue(deadlineInput.value),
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
          };

          submitBtn.disabled = true;
          submitBtn.textContent = isEdit ? 'Saving...' : 'Creating...';

          try {
            const saved = await saveEvent(payload);
            showToast(isEdit ? 'Event updated.' : 'Event created.', 'success');
            navigate(`#/admin/events/${encodeURIComponent(saved.id)}`);
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(loadFormData));
            } else if (err?.validationErrors) {
              showErrors(err.message || 'Please fix the highlighted fields.', err.validationErrors);
              summaryError.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
            } else {
              showErrors(err?.message || 'Could not save event.');
            }
          } finally {
            if (submitBtn.isConnected) {
              submitBtn.disabled = false;
              submitBtn.textContent = isEdit ? 'Save Changes' : 'Create Event';
            }
          }
        },
      },
      summaryError,
      el(
        'div',
        { className: 'stack' },
        el('h2', { className: 'card-title', textContent: 'Event Details' }),
        el(
          'div',
          { className: 'field' },
          el('label', { className: 'field-label', for: 'event-title', textContent: 'Title' }),
          titleInput,
          makeErrorSlot('title'),
        ),
        el(
          'div',
          { className: 'field' },
          el('label', {
            className: 'field-label',
            for: 'event-description',
            textContent: 'Description (optional)',
          }),
          descriptionInput,
          makeErrorSlot('description'),
        ),
        el(
          'div',
          { className: 'field' },
          el('label', {
            className: 'field-label',
            for: 'event-deadline',
            textContent: 'Deadline',
          }),
          deadlineInput,
          makeErrorSlot('deadline'),
        ),
      ),
      el(
        'div',
        { className: 'stack section-divider' },
        el('h2', { className: 'card-title', textContent: 'Assigned Members' }),
        el(
          'label',
          { className: 'check-row', for: 'event-assign-all' },
          allActiveCheckbox,
          el('span', {
            textContent: `All active members (${activeMembers.length})`,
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
          el('h2', { className: 'card-title', textContent: 'Document Requirements' }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: '+ Add Requirement',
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
        el('h2', { className: 'card-title', textContent: 'Payment Configuration' }),
        el(
          'div',
          { className: 'field' },
          el('label', {
            className: 'field-label',
            for: 'event-payment-method',
            textContent: 'Payment method',
          }),
          paymentMethodSelect,
          makeErrorSlot('paymentMethod'),
        ),
        amountCurrencyGroup,
        paypalGroup,
        ibanGroup,
        refPrefixGroup,
      ),
      el(
        'div',
        { className: 'row-between section-divider' },
        el('a', {
          href: cancelHref,
          className: 'btn btn-secondary',
          textContent: 'Cancel',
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
        textContent: isEdit ? 'Loading event...' : 'Loading members...',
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
              el('p', { className: 'muted', textContent: 'Event not found.' }),
              el(
                'div',
                { className: 'row' },
                el('a', { href: '#/admin', className: 'btn btn-secondary', textContent: 'Back to Events' }),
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
        setStatus(renderErrorBanner(err?.message || 'Unable to load event form.', loadFormData));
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
          textContent: isEdit ? '← Back to Event' : '← Back to Events',
        }),
        el('h1', {
          className: 'page-title',
          textContent: isEdit ? 'Edit Event' : 'Create Event',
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
    button.textContent = nextArchived ? 'Archiving...' : 'Unarchiving...';

    try {
      await setEventArchived(event.id, nextArchived);
      showToast(
        nextArchived ? 'Event archived.' : 'Event restored to active.',
        'success',
      );
      await loadDetail({ preserveContent: true });
    } catch (err) {
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = event.is_archived ? 'Unarchive' : 'Archive';
      }
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(() => loadDetail()));
      } else {
        showToast(err?.message || 'Could not update archive status.', 'danger');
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
      placeholder: 'Explain what needs to be fixed so the member can upload a new file...',
      value: upload.review_note || '',
      required: true,
    });
    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-danger',
      textContent: 'Reject Document',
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
            showErr('Please enter a rejection note for the member.');
            noteInput.focus();
            return;
          }
          if (trimmed.length > 1000) {
            showErr('Rejection note must be 1000 characters or fewer.');
            noteInput.focus();
            return;
          }

          submitBtn.disabled = true;
          submitBtn.textContent = 'Rejecting...';

          try {
            await reviewDocumentUpload({
              uploadId: upload.id,
              status: 'rejected',
              reviewNote: trimmed,
            });
            closeModal();
            showToast('Document rejected.', 'success');
            await loadDetail({ preserveContent: true });
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              closeModal();
              setStatus(renderPausedBanner(() => loadDetail()));
            } else {
              showErr(err?.message || 'Could not reject document.');
            }
          } finally {
            if (submitBtn.isConnected) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Reject Document';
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
          textContent: 'Rejection reason',
        }),
        noteInput,
        el('span', {
          className: 'field-hint',
          textContent: 'Visible to the member alongside the Rejected status (max 1000 chars).',
        }),
      ),
      el(
        'div',
        { className: 'modal-actions' },
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          textContent: 'Cancel',
          onClick: closeModal,
        }),
        submitBtn,
      ),
    );

    openModal({
      title: 'Reject Document',
      body: form,
    });
    noteInput.focus();
  };

  const openDeleteUploadModal = ({ memberName, reqName, upload }) => {
    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: 'Delete Document',
      onClick: async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Deleting...';
        try {
          await deleteDocumentUpload({
            uploadId: upload.id,
            filePath: upload.file_path,
          });
          closeModal();
          showToast('Document deleted and storage space freed.', 'success');
          await loadDetail({ preserveContent: true });
        } catch (err) {
          closeModal();
          if (isBackendUnavailableError(err)) {
            setStatus(renderPausedBanner(() => loadDetail()));
          } else {
            showToast(err?.message || 'Could not delete document.', 'danger');
          }
        }
      },
    });

    openModal({
      title: 'Delete Uploaded Document',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Delete "${upload.file_name}" uploaded by ${memberName} for "${reqName}"?`,
        }),
        el('p', {
          className: 'muted small no-margin',
          textContent:
            'This permanently removes the file from Storage and resets the requirement status to Missing.',
        }),
      ),
      actions: [
        {
          label: 'Cancel',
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
      textContent: 'Revert to Unpaid',
      onClick: async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Reverting...';
        try {
          await updatePaymentStatusByAdmin(payment.id, { status: 'to_pay' });
          closeModal();
          showToast(`Payment for ${memberName} reverted to To pay.`, 'success');
          await loadDetail({ preserveContent: true });
        } catch (err) {
          closeModal();
          if (isBackendUnavailableError(err)) {
            setStatus(renderPausedBanner(() => loadDetail()));
          } else {
            showToast(err?.message || 'Could not revert payment status.', 'danger');
          }
        }
      },
    });

    openModal({
      title: 'Revert Confirmed Payment',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Revert ${memberName}'s confirmed payment back to "To pay"?`,
        }),
        el('p', {
          className: 'muted small no-margin',
          textContent:
            'This clears the confirmed status and confirmation timestamp until marked received again.',
        }),
      ),
      actions: [
        {
          label: 'Cancel',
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
      placeholder: 'Optional payment note (e.g. bank reference, partial waiver, cash receipt)...',
      value: payment.note || '',
    });
    const saveBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary',
      textContent: 'Save Note',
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
            showErr('Payment note must be 500 characters or fewer.');
            noteInput.focus();
            return;
          }

          saveBtn.disabled = true;
          saveBtn.textContent = 'Saving...';

          try {
            await updatePaymentStatusByAdmin(payment.id, {
              status: payment.status,
              note: trimmed,
            });
            closeModal();
            showToast('Payment note saved.', 'success');
            await loadDetail({ preserveContent: true });
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              closeModal();
              setStatus(renderPausedBanner(() => loadDetail()));
            } else {
              showErr(err?.message || 'Could not save payment note.');
            }
          } finally {
            if (saveBtn.isConnected) {
              saveBtn.disabled = false;
              saveBtn.textContent = 'Save Note';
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
          textContent: 'Payment note (optional)',
        }),
        noteInput,
        el('span', {
          className: 'field-hint',
          textContent: 'Leave blank and save to clear the note (max 500 chars).',
        }),
      ),
      el(
        'div',
        { className: 'modal-actions' },
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          textContent: 'Cancel',
          onClick: closeModal,
        }),
        saveBtn,
      ),
    );

    openModal({
      title: 'Payment Note',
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
              textContent: '← Back to Events',
            }),
            el('h1', { className: 'page-title', textContent: 'Event Not Found' }),
          ),
        ),
      );
      contentSlot.appendChild(
        el(
          'div',
          { className: 'card stack' },
          el('p', {
            className: 'muted',
            textContent: 'This event does not exist or may have been removed.',
          }),
          el(
            'div',
            { className: 'row' },
            el('a', {
              href: '#/admin',
              className: 'btn btn-primary',
              textContent: 'Back to Events',
            }),
          ),
        ),
      );
      return;
    }

    const { event, eventMembers, requirements, uploads, payments, members } = detail;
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
      textContent: event.is_archived ? 'Unarchive' : 'Archive',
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
            textContent: '← Back to Events',
          }),
          el(
            'div',
            { className: 'row-wrap' },
            el('h1', { className: 'page-title', textContent: event.title }),
            event.is_archived ? statusBadge('Archived', 'neutral') : null,
            renderDeadlineBadge(event.deadline),
          ),
        ),
        el(
          'div',
          { className: 'row-wrap' },
          el('a', {
            href: `#/admin/events/${encodedId}/edit`,
            className: 'btn btn-secondary btn-sm',
            textContent: 'Edit Event',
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
        const missingRequiredCount = requiredReqs.filter((r) => !uploadByReqId.has(r.id)).length;
        const pendingReviewCount = memberUploads.filter((u) => u.status === 'uploaded').length;
        const approvedCount = memberUploads.filter((u) => u.status === 'approved').length;
        const rejectedCount = memberUploads.filter((u) => u.status === 'rejected').length;
        const payment = paymentByMember.get(em.member_id) ?? null;
        const isUnpaid = event.payment_enabled
          ? payment?.status !== 'paid'
          : Boolean(payment && payment.status !== 'paid');

        return {
          memberId: em.member_id,
          assignedAt: em.assigned_at,
          fullName: member?.full_name || member?.email || em.member_id,
          email: member?.email || '',
          isActive: member ? member.is_active !== false : true,
          memberUploads,
          uploadByReqId,
          missingRequiredCount,
          pendingReviewCount,
          approvedCount,
          rejectedCount,
          payment,
          isUnpaid,
        };
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName));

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
      el('h2', { className: 'card-title', textContent: 'Event Overview' }),
      el(
        'div',
        { className: 'detail-grid' },
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Deadline' }),
          el('span', { className: 'kv-value', textContent: formatDateTime(event.deadline) }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Assigned Members' }),
          el('span', {
            className: 'kv-value',
            textContent: pluralize(eventMembers.length, 'member'),
          }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Documents' }),
          el('span', {
            className: 'kv-value',
            textContent:
              requirements.length === 0
                ? 'None required'
                : `${requirements.length} total (${requiredCount} must-have) · ${uploads.length} uploaded`,
          }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Payments' }),
          el('span', {
            className: 'kv-value',
            textContent: event.payment_enabled
              ? `${paidCount} paid · ${unpaidCount} unpaid`
              : 'No payment required',
          }),
        ),
      ),
      event.description
        ? el(
            'div',
            { className: 'stack-sm section-divider' },
            el('span', { className: 'kv-label', textContent: 'Description' }),
            el('p', { className: 'pre-wrap small', textContent: event.description }),
          )
        : el('p', { className: 'muted small', textContent: 'No description provided.' }),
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
          textContent: 'Export Payments CSV',
          onClick: () => {
            const csv = buildEventPaymentsCsv(event, buildExportRows());
            const filename = buildPaymentsCsvFilename(event);
            triggerCsvDownload(filename, csv);
            showToast(`Exported ${filename}.`, 'success');
          },
        })
      : null;

    // Payment Card
    const paymentChildren = [
      el(
        'div',
        { className: 'row-between' },
        el('h2', { className: 'card-title', textContent: 'Payment Details' }),
        exportCsvBtn,
      ),
    ];

    if (!event.payment_enabled) {
      paymentChildren.push(
        el('p', {
          className: 'muted small',
          textContent:
            payments.length > 0
              ? 'No payment is currently configured for this event, though historical payment records exist.'
              : 'No payment is configured for this event.',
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
          el('span', { className: 'kv-label', textContent: 'Method' }),
          el('span', {
            className: 'kv-value',
            textContent: PAYMENT_METHOD_LABELS[event.payment_method] || event.payment_method,
          }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Amount' }),
          el('span', { className: 'kv-value', textContent: amountFormatted }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Currency' }),
          el('span', { className: 'kv-value', textContent: event.payment_currency }),
        ),
      );

      if (event.payment_method === 'paypal' && event.payment_paypal_handle) {
        const paypalUrl = `https://paypal.me/${encodeURIComponent(event.payment_paypal_handle)}`;
        paymentGrid.appendChild(
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'PayPal.me Handle' }),
            el(
              'div',
              { className: 'row-wrap' },
              el('span', {
                className: 'kv-value mono',
                textContent: `@${event.payment_paypal_handle}`,
              }),
              createCopyButton('Copy Link', paypalUrl),
            ),
          ),
        );
      }

      if (event.payment_method === 'iban') {
        paymentGrid.appendChild(
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'Account Holder' }),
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
              createCopyButton('Copy IBAN', formatIban(event.payment_iban)),
            ),
          ),
        );
      }

      if (event.payment_reference_prefix) {
        paymentGrid.appendChild(
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'Reference Prefix' }),
            el('span', { className: 'kv-value mono', textContent: event.payment_reference_prefix }),
          ),
        );
      }

      paymentChildren.push(paymentGrid);
    }

    const paymentCard = el('section', { className: 'card stack' }, paymentChildren);

    // Requirements Card
    const reqCardChildren = [
      el('h2', { className: 'card-title', textContent: 'Document Requirements' }),
    ];

    if (requirements.length === 0) {
      reqCardChildren.push(
        el('p', {
          className: 'muted small',
          textContent: 'No document requirements configured for this event.',
        }),
      );
    } else {
      const reqList = el('div', { className: 'member-list' });
      for (const req of requirements) {
        const reqUploads = uploadsByReq.get(req.id) ?? [];
        const approvedCount = reqUploads.filter((u) => u.status === 'approved').length;
        const pendingCount = reqUploads.filter((u) => u.status === 'uploaded').length;
        const rejectedCount = reqUploads.filter((u) => u.status === 'rejected').length;

        const badges = [
          req.is_required
            ? statusBadge('Must-have', 'info')
            : statusBadge('Optional', 'neutral'),
          statusBadge(`${reqUploads.length}/${eventMembers.length} uploaded`, 'neutral'),
        ];
        if (approvedCount > 0) badges.push(statusBadge(`${approvedCount} approved`, 'success'));
        if (pendingCount > 0) badges.push(statusBadge(`${pendingCount} pending`, 'warning'));
        if (rejectedCount > 0) badges.push(statusBadge(`${rejectedCount} rejected`, 'danger'));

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
        el('span', { className: 'stat-label', textContent: 'Assigned Members' }),
        el('span', { className: 'stat-value', textContent: String(assignedRows.length) }),
        el('span', {
          className: 'stat-sub',
          textContent: pluralize(assignedRows.length, 'member'),
        }),
      ),
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Missing Must-Have Docs' }),
        el('span', { className: 'stat-value', textContent: String(totalMissingMustHaveDocs) }),
        el('span', {
          className: 'stat-sub',
          textContent:
            requiredCount === 0
              ? 'No required docs'
              : `${pluralize(membersMissingMustHaveCount, 'member')} missing`,
        }),
      ),
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Pending Doc Reviews' }),
        el('span', { className: 'stat-value', textContent: String(totalPendingReviews) }),
        el('span', {
          className: 'stat-sub',
          textContent: `${pluralize(membersWithPendingReviewCount, 'member')} awaiting review`,
        }),
      ),
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Paid' }),
        el('span', {
          className: 'stat-value',
          textContent: event.payment_enabled ? `${paidCount} / ${assignedRows.length}` : 'N/A',
        }),
        el('span', {
          className: 'stat-sub',
          textContent: event.payment_enabled
            ? `${unpaidCount} unpaid`
            : 'No payment required',
        }),
      ),
    );

    const filterOptions = [
      { id: 'all', label: `All (${assignedRows.length})` },
      {
        id: 'missing_must_have',
        label: `Missing Must-Have Docs (${membersMissingMustHaveCount})`,
      },
      {
        id: 'pending_review',
        label: `Pending Review (${membersWithPendingReviewCount})`,
      },
      { id: 'unpaid', label: `Unpaid (${unpaidCount})` },
    ];

    const filterBarSlot = el('div');
    const memberReviewListSlot = el('div', { className: 'stack' });

    const renderMemberDocRow = (row, req) => {
      const upload = row.uploadByReqId.get(req.id) ?? null;
      const fallbackSlot = el('div', { className: 'hidden' });

      const infoChildren = [
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'checklist-name', textContent: req.name }),
          req.is_required
            ? statusBadge('Must-have', 'info')
            : statusBadge('Optional', 'neutral'),
          renderUploadStatusBadge(upload, req.is_required),
        ),
      ];

      if (upload) {
        infoChildren.push(
          el(
            'div',
            { className: 'checklist-file-meta small muted' },
            el('span', { className: 'checklist-filename', textContent: upload.file_name }),
            el('span', {
              textContent: `· ${formatBytes(upload.file_size_bytes)} · Uploaded ${formatDateTime(upload.uploaded_at)}`,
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
              el('strong', { textContent: 'Review note: ' }),
              el('span', { textContent: upload.review_note }),
            ),
          );
        }
      }

      infoChildren.push(fallbackSlot);

      let actionsNode = null;
      if (upload) {
        const viewBtn = el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: 'View / Download',
        });

        const approveBtn = el('button', {
          type: 'button',
          className: 'btn btn-success btn-sm',
          disabled: upload.status === 'approved',
          title: upload.status === 'approved' ? 'Already approved' : 'Approve this document',
          textContent: 'Approve',
        });

        const rejectBtn = el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: 'Reject',
          onClick: () =>
            openRejectModal({
              memberName: row.fullName,
              reqName: req.name,
              upload,
            }),
        });

        const deleteBtn = el('button', {
          type: 'button',
          className: 'btn btn-danger btn-sm',
          textContent: 'Delete',
          onClick: () =>
            openDeleteUploadModal({
              memberName: row.fullName,
              reqName: req.name,
              upload,
            }),
        });

        viewBtn.addEventListener('click', async () => {
          viewBtn.disabled = true;
          viewBtn.textContent = 'Opening...';
          try {
            const signedUrl = await createDocumentSignedUrl(upload.file_path);
            openExternalUrlWithFallback(signedUrl, fallbackSlot, `Open ${upload.file_name}`);
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(() => loadDetail()));
            } else {
              showToast(err?.message || 'Could not generate download link.', 'danger');
            }
          } finally {
            if (viewBtn.isConnected) {
              viewBtn.disabled = false;
              viewBtn.textContent = 'View / Download';
            }
          }
        });

        approveBtn.addEventListener('click', async () => {
          approveBtn.disabled = true;
          rejectBtn.disabled = true;
          deleteBtn.disabled = true;
          approveBtn.textContent = 'Approving...';

          try {
            await reviewDocumentUpload({
              uploadId: upload.id,
              status: 'approved',
              reviewNote: '',
            });
            showToast('Document approved.', 'success');
            await loadDetail({ preserveContent: true });
          } catch (err) {
            if (approveBtn.isConnected) {
              approveBtn.disabled = upload.status === 'approved';
              rejectBtn.disabled = false;
              deleteBtn.disabled = false;
              approveBtn.textContent = 'Approve';
            }
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(() => loadDetail()));
            } else {
              showToast(err?.message || 'Could not approve document.', 'danger');
            }
          }
        });

        actionsNode = el(
          'div',
          { className: 'row-wrap admin-doc-actions' },
          viewBtn,
          approveBtn,
          rejectBtn,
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
      const methodLabel = PAYMENT_METHOD_LABELS[payment.method] || payment.method || 'Payment';
      const amountText = formatCents(payment.amount_cents, payment.currency);

      const infoChildren = [
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'checklist-name', textContent: 'Payment' }),
          statusBadge(pMeta.label, pMeta.variant),
          el('span', {
            className: 'small payment-amount',
            textContent: `${methodLabel} · ${amountText} (${payment.currency})`,
          }),
        ),
      ];

      const metaParts = [];
      if (payment.member_marked_pending_at) {
        metaParts.push(`Member marked paid ${formatDateTime(payment.member_marked_pending_at)}`);
      }
      if (payment.status === 'paid' && payment.marked_at) {
        const marker = payment.marked_by ? memberById.get(payment.marked_by) : null;
        const markerName = marker?.full_name || marker?.email || payment.marked_by || '';
        metaParts.push(
          `Confirmed ${formatDateTime(payment.marked_at)}${markerName ? ` by ${markerName}` : ''}`,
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
            el('strong', { textContent: 'Note: ' }),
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
        textContent: payment.note ? 'Edit Note' : 'Add Note',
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
          textContent: 'Mark Received',
          onClick: async () => {
            setButtonsDisabled(true);
            markReceivedBtn.textContent = 'Saving...';
            try {
              await updatePaymentStatusByAdmin(payment.id, { status: 'paid' });
              showToast(`Marked ${row.fullName}'s payment as received.`, 'success');
              await loadDetail({ preserveContent: true });
            } catch (err) {
              if (markReceivedBtn.isConnected) {
                setButtonsDisabled(false);
                markReceivedBtn.textContent = 'Mark Received';
              }
              if (isBackendUnavailableError(err)) {
                setStatus(renderPausedBanner(() => loadDetail()));
              } else {
                showToast(err?.message || 'Could not update payment status.', 'danger');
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
          textContent: 'Revert to Unpaid',
          onClick: async () => {
            if (payment.status === 'paid') {
              openRevertPaidModal({
                memberName: row.fullName,
                payment,
              });
              return;
            }
            setButtonsDisabled(true);
            revertBtn.textContent = 'Reverting...';
            try {
              await updatePaymentStatusByAdmin(payment.id, { status: 'to_pay' });
              showToast(`Reverted ${row.fullName}'s payment to To pay.`, 'success');
              await loadDetail({ preserveContent: true });
            } catch (err) {
              if (revertBtn.isConnected) {
                setButtonsDisabled(false);
                revertBtn.textContent = 'Revert to Unpaid';
              }
              if (isBackendUnavailableError(err)) {
                setStatus(renderPausedBanner(() => loadDetail()));
              } else {
                showToast(err?.message || 'Could not revert payment status.', 'danger');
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
          { className: 'filter-bar', role: 'group', ariaLabel: 'Filter assigned members' },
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
      if (activeFilter === 'missing_must_have') {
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
            textContent: 'No members are currently assigned to this event.',
          }),
        );
        return;
      }

      if (filteredRows.length === 0) {
        let emptyMessage = 'No members match the selected filter.';
        if (activeFilter === 'missing_must_have') {
          emptyMessage =
            requiredCount === 0
              ? 'This event has no must-have document requirements.'
              : 'All assigned members have uploaded every must-have document.';
        } else if (activeFilter === 'pending_review') {
          emptyMessage = 'No uploaded documents are currently pending review.';
        } else if (activeFilter === 'unpaid') {
          emptyMessage = event.payment_enabled
            ? 'All assigned members have paid.'
            : 'No payment is configured for this event.';
        }
        memberReviewListSlot.appendChild(
          el('div', { className: 'empty-state', textContent: emptyMessage }),
        );
        return;
      }

      const cardsList = el('div', { className: 'stack' });
      for (const row of filteredRows) {
        const statusBadges = [];
        if (requirements.length === 0) {
          statusBadges.push(statusBadge('Docs: None', 'neutral'));
        } else {
          statusBadges.push(
            statusBadge(
              `Docs: ${row.memberUploads.length}/${requirements.length} uploaded`,
              row.missingRequiredCount === 0 ? 'info' : 'neutral',
            ),
          );
          if (row.approvedCount > 0) {
            statusBadges.push(statusBadge(`${row.approvedCount} approved`, 'success'));
          }
          if (row.pendingReviewCount > 0) {
            statusBadges.push(statusBadge(`${row.pendingReviewCount} pending`, 'warning'));
          }
          if (row.rejectedCount > 0) {
            statusBadges.push(statusBadge(`${row.rejectedCount} rejected`, 'danger'));
          }
        }

        if (event.payment_enabled || row.payment) {
          const pMeta =
            PAYMENT_STATUS_META[row.payment?.status || 'to_pay'] || PAYMENT_STATUS_META.to_pay;
          statusBadges.push(statusBadge(`Payment: ${pMeta.label}`, pMeta.variant));
        }

        const docRowsNode =
          requirements.length === 0
            ? el('p', {
                className: 'muted small no-margin',
                textContent: 'No document requirements configured for this event.',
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
                  !row.isActive ? statusBadge('Archived', 'neutral') : null,
                ),
                row.email ? el('span', { className: 'member-email', textContent: row.email }) : null,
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
        el('h2', { className: 'card-title', textContent: 'Assigned Members & Document Review' }),
        statusBadge(pluralize(assignedRows.length, 'assigned'), 'neutral'),
      ),
      statsStrip,
      filterBarSlot,
      memberReviewListSlot,
    );

    contentSlot.append(metaCard, paymentCard, requirementsCard, membersCard);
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
          el('a', { href: '#/admin', className: 'btn btn-ghost btn-sm', textContent: '← Back to Events' }),
        ),
      );
      contentSlot.appendChild(
        el('div', { className: 'empty-state', textContent: 'Loading event details...' }),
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
        showToast(err?.message || 'Unable to refresh event details.', 'danger');
      } else {
        setStatus(renderErrorBanner(err?.message || 'Unable to load event details.', () => loadDetail()));
      }
    }
  };

  root.append(headerSlot, statusSlot, contentSlot);
  void loadDetail();
  return root;
}
