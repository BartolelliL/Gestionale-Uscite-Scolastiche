import { CONFIG } from '../../config.js';
import {
  createDocumentSignedUrl,
  listMemberEvents,
  markPaymentPendingByMember,
  uploadMemberDocument,
} from '../api.js';
import { buildPaymentInstructions } from '../payments.js';
import {
  createCopyButton,
  openExternalUrlWithFallback,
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
  isBackendUnavailableError,
  validateUploadFile,
} from '../utils.js';

const MEMBER_PAYMENT_STATUS_META = {
  paid: { label: 'Paid', variant: 'success' },
  pending: { label: 'Pending', variant: 'warning' },
  to_pay: { label: 'To pay', variant: 'neutral' },
};

const PAYMENT_METHOD_LABELS = {
  paypal: 'PayPal',
  iban: 'Bank Transfer (IBAN)',
  physical: 'Physical / Cash',
};

function renderMemberPaymentBadge(ev) {
  if (!ev?.payment_enabled && ev?.payment?.status !== 'paid') {
    return statusBadge('No payment', 'neutral');
  }
  const status = ev.payment?.status || 'to_pay';
  const meta = MEMBER_PAYMENT_STATUS_META[status] || MEMBER_PAYMENT_STATUS_META.to_pay;
  return statusBadge(meta.label, meta.variant);
}

export function renderMemberDashboardView({ profile } = {}) {
  const root = el('div', { className: 'stack-lg' });

  let events = [];
  let showArchived = false;
  let loading = true;
  let hasLoaded = false;
  let loadFailed = false;
  let loadGen = 0;

  const uploadingKeys = new Set();
  const markingPaymentIds = new Set();
  const errorByReqKey = new Map();

  const statusSlot = el('div', { className: 'stack-sm' });
  const controlsSlot = el('div');
  const listSlot = el('div', { className: 'stack' });

  const setStatus = (node) => {
    clearElement(statusSlot);
    if (node) statusSlot.appendChild(node);
  };

  const renderControls = () => {
    clearElement(controlsSlot);
    const archivedCount = events.filter((ev) => Boolean(ev.is_archived)).length;
    if (archivedCount === 0) return;

    const toggleInput = el('input', {
      id: 'member-show-archived',
      type: 'checkbox',
      checked: showArchived,
      onChange: () => {
        showArchived = toggleInput.checked;
        renderList();
      },
    });

    controlsSlot.appendChild(
      el(
        'label',
        { className: 'toggle-pill', for: 'member-show-archived' },
        toggleInput,
        el('span', { textContent: `Show archived events (${archivedCount})` }),
      ),
    );
  };

  const renderRequirementRow = (ev, req) => {
    const upload = ev.uploadByReqId?.get(req.id) ?? null;
    const reqKey = `${ev.id}:${req.id}`;
    const isUploading = uploadingKeys.has(reqKey);
    const inlineError = errorByReqKey.get(reqKey) || '';
    const isApproved = upload?.status === 'approved';

    const itemChildren = [
      el(
        'div',
        { className: 'checklist-item-header' },
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'checklist-name', textContent: req.name }),
          req.is_required
            ? statusBadge('Must-have', 'info')
            : statusBadge('Optional', 'neutral'),
        ),
        renderUploadStatusBadge(upload, req.is_required),
      ),
    ];

    if (upload?.status === 'rejected') {
      itemChildren.push(
        el(
          'div',
          { className: 'callout callout-danger small', role: 'note' },
          upload.review_note
            ? [
                el('strong', { textContent: 'Rejection note: ' }),
                el('span', { textContent: upload.review_note }),
              ]
            : el('span', {
                textContent: 'This document was rejected. Please upload a replacement file.',
              }),
        ),
      );
    }

    if (upload) {
      itemChildren.push(
        el(
          'div',
          { className: 'checklist-file-meta small muted' },
          el('span', { className: 'checklist-filename', textContent: upload.file_name }),
          el('span', {
            textContent: `· ${formatBytes(upload.file_size_bytes)} · Uploaded ${formatDateTime(upload.uploaded_at)}`,
          }),
        ),
      );
    }

    if (inlineError) {
      itemChildren.push(
        el(
          'div',
          { className: 'banner banner-danger small', role: 'alert' },
          el('span', { textContent: inlineError }),
        ),
      );
    }

    const fallbackSlot = el('div', { className: 'hidden' });
    const actionsRow = el('div', { className: 'row-wrap checklist-actions' });

    if (upload) {
      const viewBtn = el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        textContent: 'View file',
        onClick: async () => {
          viewBtn.disabled = true;
          viewBtn.textContent = 'Opening...';
          try {
            const signedUrl = await createDocumentSignedUrl(upload.file_path);
            openExternalUrlWithFallback(signedUrl, fallbackSlot, `Open ${upload.file_name}`);
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(loadEvents));
            } else {
              showToast(err?.message || 'Could not open file.', 'danger');
            }
          } finally {
            if (viewBtn.isConnected) {
              viewBtn.disabled = false;
              viewBtn.textContent = 'View file';
            }
          }
        },
      });
      actionsRow.appendChild(viewBtn);
    }

    if (isApproved) {
      actionsRow.appendChild(
        el('span', {
          className: 'lock-notice small',
          textContent: 'Approved (locked)',
        }),
      );
    } else {
      const inputId = `upload-${ev.id}-${req.id}`;
      const fileInput = el('input', {
        id: inputId,
        type: 'file',
        className: 'sr-only',
        accept: '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png',
        disabled: isUploading,
        onChange: async () => {
          const selectedFile = fileInput.files?.[0];
          fileInput.value = '';
          if (!selectedFile) return;

          errorByReqKey.delete(reqKey);
          const check = validateUploadFile(
            selectedFile,
            CONFIG.MAX_FILE_SIZE_BYTES,
            CONFIG.ALLOWED_MIME_TYPES,
          );
          if (!check.ok) {
            errorByReqKey.set(reqKey, check.error);
            showToast(check.error, 'danger');
            renderList();
            return;
          }

          uploadingKeys.add(reqKey);
          renderList();

          try {
            const savedUpload = await uploadMemberDocument({
              eventId: ev.id,
              memberId: profile.id,
              requirementId: req.id,
              file: selectedFile,
              previousFilePath: upload?.file_path || null,
            });
            ev.uploadByReqId.set(req.id, savedUpload);
            const idx = ev.uploads.findIndex((u) => u.requirement_id === req.id);
            if (idx >= 0) {
              ev.uploads[idx] = savedUpload;
            } else {
              ev.uploads.push(savedUpload);
            }
            showToast(`Uploaded "${savedUpload.file_name}".`, 'success');
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(loadEvents));
            } else {
              const message = err?.message || 'Could not upload document.';
              errorByReqKey.set(reqKey, message);
              showToast(message, 'danger');
              if (/approved/i.test(message)) {
                void loadEvents();
              }
            }
          } finally {
            uploadingKeys.delete(reqKey);
            renderList();
          }
        },
      });

      const picker = el(
        'label',
        {
          className: `file-picker${isUploading ? ' disabled' : ''}`,
          for: inputId,
        },
        fileInput,
        el('span', {
          className: `btn btn-sm ${upload ? 'btn-secondary' : 'btn-primary'} file-picker-btn`,
          textContent: isUploading
            ? 'Uploading...'
            : upload
              ? 'Replace file'
              : 'Upload file',
        }),
      );
      actionsRow.appendChild(picker);
    }

    itemChildren.push(actionsRow, fallbackSlot);

    return el('div', { className: 'checklist-item stack-sm' }, itemChildren);
  };

  const renderPaymentSection = (ev) => {
    if (!ev.payment_enabled && ev.payment?.status !== 'paid') {
      return el(
        'div',
        { className: 'payment-box stack-sm section-divider' },
        el(
          'div',
          { className: 'row-between' },
          el('span', { className: 'kv-label', textContent: 'Payment' }),
          statusBadge('No payment', 'neutral'),
        ),
        el('p', {
          className: 'muted small no-margin',
          textContent: 'No payment is required for this event.',
        }),
      );
    }

    const effectiveEvent = ev.payment
      ? {
          ...ev,
          payment_enabled: true,
          payment_method: ev.payment.method ?? ev.payment_method,
          payment_amount_cents: ev.payment.amount_cents ?? ev.payment_amount_cents,
          payment_currency: ev.payment.currency ?? ev.payment_currency,
        }
      : ev;

    const memberName = profile?.full_name || profile?.email || '';
    const instructions = buildPaymentInstructions(effectiveEvent, memberName);
    const payStatus = ev.payment?.status || 'to_pay';
    const method = instructions?.method || effectiveEvent.payment_method || '';
    const methodLabel = PAYMENT_METHOD_LABELS[method] || method || 'Payment';
    const currency = instructions?.currency || effectiveEvent.payment_currency || 'EUR';
    const amountText =
      instructions?.formattedAmount ??
      formatCents(effectiveEvent.payment_amount_cents, currency);

    const children = [
      el(
        'div',
        { className: 'row-between' },
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'kv-label', textContent: 'Payment' }),
          el('span', {
            className: 'small payment-amount',
            textContent: `${methodLabel} · ${amountText} (${currency})`,
          }),
        ),
        renderMemberPaymentBadge(ev),
      ),
    ];

    if (payStatus === 'paid') {
      const confirmedText = ev.payment?.marked_at
        ? `Payment confirmed on ${formatDateTime(ev.payment.marked_at)}.`
        : 'Payment confirmed.';
      children.push(
        el(
          'div',
          { className: 'callout callout-success small', role: 'status' },
          el('span', { textContent: confirmedText }),
        ),
      );
    } else if (payStatus === 'pending') {
      const pendingText = ev.payment?.member_marked_pending_at
        ? `Marked as paid — awaiting admin confirmation (${formatDateTime(ev.payment.member_marked_pending_at)}).`
        : 'Marked as paid — awaiting admin confirmation.';
      children.push(
        el(
          'div',
          { className: 'callout callout-warning small', role: 'status' },
          el('span', { textContent: pendingText }),
        ),
      );
    }

    if (ev.payment?.note) {
      children.push(
        el(
          'div',
          { className: 'callout callout-neutral small', role: 'note' },
          el('strong', { textContent: 'Admin note: ' }),
          el('span', { textContent: ev.payment.note }),
        ),
      );
    }

    if (payStatus !== 'paid' && instructions) {
      const paymentId = ev.payment?.id || null;
      const isMarking = Boolean(paymentId && markingPaymentIds.has(paymentId));

      const makeMarkPaidButton = (variantClass = 'btn-secondary') => {
        if (!paymentId || payStatus !== 'to_pay') return null;
        return el('button', {
          type: 'button',
          className: `btn ${variantClass} btn-sm`,
          disabled: isMarking,
          textContent: isMarking ? 'Updating...' : "I've paid",
          onClick: async () => {
            if (markingPaymentIds.has(paymentId)) return;
            markingPaymentIds.add(paymentId);
            renderList();

            try {
              const updatedPayment = await markPaymentPendingByMember(paymentId);
              ev.payment = updatedPayment;
              showToast('Marked as paid — awaiting admin confirmation.', 'success');
            } catch (err) {
              if (isBackendUnavailableError(err)) {
                setStatus(renderPausedBanner(loadEvents));
              } else {
                const message = err?.message || 'Could not update payment status.';
                showToast(message, 'danger');
                if (/forbidden|transition|status/i.test(message)) {
                  void loadEvents();
                }
              }
            } finally {
              markingPaymentIds.delete(paymentId);
              renderList();
            }
          },
        });
      };

      const instructionsBox = el('div', { className: 'payment-instructions stack-sm' });

      if (method === 'paypal') {
        const actionsRow = el('div', { className: 'row-wrap' });
        if (instructions.paypalUrl) {
          actionsRow.appendChild(
            el('a', {
              href: instructions.paypalUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              className: 'btn btn-primary btn-sm',
              textContent: 'Pay with PayPal',
            }),
          );
        }
        const markBtn = makeMarkPaidButton('btn-secondary');
        if (markBtn) actionsRow.appendChild(markBtn);
        if (actionsRow.children.length > 0) {
          instructionsBox.appendChild(actionsRow);
        }

        if (instructions.reference) {
          instructionsBox.appendChild(
            el(
              'div',
              { className: 'payment-detail-row' },
              el(
                'div',
                { className: 'kv-item grow' },
                el('span', { className: 'kv-label', textContent: 'Reference / Note' }),
                el('span', {
                  className: 'kv-value mono',
                  textContent: instructions.reference,
                }),
              ),
              createCopyButton('Copy reference', instructions.reference),
            ),
          );
          instructionsBox.appendChild(
            el('p', {
              className: 'muted small no-margin',
              textContent:
                'Include this reference in your PayPal payment note so your admin can confirm it.',
            }),
          );
        }
      } else if (method === 'iban') {
        instructionsBox.appendChild(
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'Account Holder' }),
            el('span', {
              className: 'kv-value',
              textContent: instructions.ibanHolder || '—',
            }),
          ),
        );

        instructionsBox.appendChild(
          el(
            'div',
            { className: 'payment-detail-row' },
            el(
              'div',
              { className: 'kv-item grow' },
              el('span', { className: 'kv-label', textContent: 'IBAN' }),
              el('span', {
                className: 'kv-value mono',
                textContent: instructions.ibanFormatted || '—',
              }),
            ),
            instructions.ibanRaw || instructions.ibanFormatted
              ? createCopyButton('Copy IBAN', instructions.ibanRaw || instructions.ibanFormatted)
              : null,
          ),
        );

        if (instructions.reference) {
          instructionsBox.appendChild(
            el(
              'div',
              { className: 'payment-detail-row' },
              el(
                'div',
                { className: 'kv-item grow' },
                el('span', { className: 'kv-label', textContent: 'Causale / Reference' }),
                el('span', {
                  className: 'kv-value mono',
                  textContent: instructions.reference,
                }),
              ),
              createCopyButton('Copy reference', instructions.reference),
            ),
          );
        }

        const markBtn = makeMarkPaidButton('btn-primary');
        if (markBtn) {
          instructionsBox.appendChild(el('div', { className: 'row-wrap' }, markBtn));
        }
      } else if (method === 'physical') {
        instructionsBox.appendChild(
          el('p', {
            className: 'muted small no-margin',
            textContent: `Please pay ${amountText} (${currency}) in cash or in person to your group administrator. Your admin will mark this payment as Paid once received.`,
          }),
        );
      }

      children.push(instructionsBox);
    }

    return el('div', { className: 'payment-box stack-sm section-divider' }, children);
  };

  const renderEventCard = (ev) => {
    const docsSectionChildren = [
      el(
        'div',
        { className: 'row-between' },
        el('h3', { className: 'section-subtitle', textContent: 'Documents' }),
        el('span', {
          className: 'muted small',
          textContent: `PDF, JPG, PNG · Max ${formatBytes(CONFIG.MAX_FILE_SIZE_BYTES)}`,
        }),
      ),
    ];

    if (ev.requirements.length === 0) {
      docsSectionChildren.push(
        el('p', {
          className: 'muted small no-margin',
          textContent: 'No documents are required for this event.',
        }),
      );
    } else {
      docsSectionChildren.push(
        el(
          'div',
          { className: 'checklist-list' },
          ev.requirements.map((req) => renderRequirementRow(ev, req)),
        ),
      );
    }

    return el(
      'article',
      { className: 'card event-card stack' },
      el(
        'div',
        { className: 'stack-sm' },
        el(
          'div',
          { className: 'row-between' },
          el('h2', { className: 'card-title', textContent: ev.title }),
          el(
            'div',
            { className: 'row-wrap' },
            ev.is_archived ? statusBadge('Archived', 'neutral') : null,
            renderDeadlineBadge(ev.deadline),
            renderMemberPaymentBadge(ev),
          ),
        ),
        el('p', {
          className: 'muted small event-deadline-line',
          textContent: `Deadline: ${formatDateTime(ev.deadline)}`,
        }),
        ev.description
          ? el('p', { className: 'pre-wrap small muted', textContent: ev.description })
          : null,
      ),
      el('div', { className: 'stack-sm section-divider' }, docsSectionChildren),
      renderPaymentSection(ev),
    );
  };

  const renderList = () => {
    clearElement(listSlot);

    if (loading) {
      listSlot.appendChild(
        el('div', { className: 'empty-state', textContent: 'Loading your assigned events...' }),
      );
      return;
    }

    if (loadFailed && !hasLoaded) {
      return;
    }

    if (events.length === 0) {
      listSlot.appendChild(
        el('div', {
          className: 'empty-state',
          textContent: 'You are not assigned to any events yet.',
        }),
      );
      return;
    }

    const visible = showArchived ? events : events.filter((ev) => !ev.is_archived);
    if (visible.length === 0) {
      listSlot.appendChild(
        el('div', {
          className: 'empty-state',
          textContent:
            'No active assigned events. Toggle "Show archived events" above to view past events.',
        }),
      );
      return;
    }

    const eventList = el('div', { className: 'event-list' });
    for (const ev of visible) {
      eventList.appendChild(renderEventCard(ev));
    }
    listSlot.appendChild(eventList);
  };

  const loadEvents = async () => {
    if (!profile?.id) {
      loading = false;
      renderControls();
      renderList();
      return;
    }

    const gen = ++loadGen;
    loading = true;
    loadFailed = false;
    setStatus(null);
    renderControls();
    renderList();

    try {
      const data = await listMemberEvents(profile.id);
      if (gen !== loadGen) return;
      events = data;
      hasLoaded = true;
    } catch (err) {
      if (gen !== loadGen) return;
      loadFailed = true;
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(loadEvents));
      } else {
        setStatus(renderErrorBanner(err?.message || 'Unable to load your events.', loadEvents));
      }
    } finally {
      if (gen !== loadGen) return;
      loading = false;
      renderControls();
      renderList();
    }
  };

  root.append(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title', textContent: 'My Events' }),
        el('p', {
          className: 'muted small',
          textContent: 'Upload required documents and track payment status for your assigned events.',
        }),
      ),
      controlsSlot,
    ),
    statusSlot,
    listSlot,
  );

  void loadEvents();
  return root;
}
