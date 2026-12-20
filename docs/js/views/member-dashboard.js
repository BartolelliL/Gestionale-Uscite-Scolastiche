import { CONFIG } from '../../config.js';
import {
  createDocumentSignedUrl,
  listMemberEvents,
  markPaymentPendingByMember,
  updateMemberParticipation,
  uploadMemberDocument,
} from '../api.js';
import { buildPaymentInstructions } from '../payments.js';
import { evaluateMemberParticipation } from '../participation.js';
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
  isBackendUnavailableError,
  validateUploadFile,
} from '../utils.js';

const MEMBER_PAYMENT_STATUS_META = {
  paid: { label: 'Pagato', variant: 'success' },
  pending: { label: 'In attesa', variant: 'warning' },
  to_pay: { label: 'Da pagare', variant: 'neutral' },
};

const PAYMENT_METHOD_LABELS = {
  paypal: 'PayPal',
  iban: 'Bonifico (IBAN)',
  physical: 'Fisico / Contanti',
  all: 'Tutti i metodi accettati',
};

function renderMemberPaymentBadge(ev) {
  if (!ev?.payment_enabled && ev?.payment?.status !== 'paid') {
    return statusBadge('Nessun pagamento', 'neutral');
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
  const savingParticipationIds = new Set();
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
        el('span', { textContent: `Mostra eventi archiviati (${archivedCount})` }),
      ),
    );
  };

  const renderRequirementRow = (ev, req) => {
    const upload = ev.uploadByReqId?.get(req.id) ?? null;
    const reqKey = `${ev.id}:${req.id}`;
    const isUploading = uploadingKeys.has(reqKey);
    const inlineError = errorByReqKey.get(reqKey) || '';
    const isApproved = upload?.status === 'approved';
    const isPaperDelivered = upload?.status === 'paper_delivered';
    const isDeclined = ev.participationResponse === 'not_attending';

    const itemChildren = [
      el(
        'div',
        { className: 'checklist-item-header' },
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'checklist-name', textContent: req.name }),
          req.is_required
            ? statusBadge('Obbligatorio', 'info')
            : statusBadge('Opzionale', 'neutral'),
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
                el('strong', { textContent: 'Motivo del rifiuto: ' }),
                el('span', { textContent: upload.review_note }),
              ]
            : el('span', {
                textContent: 'Questo documento è stato rifiutato. Carica un nuovo file.',
              }),
        ),
      );
    } else if (isPaperDelivered) {
      itemChildren.push(
        el('div', {
          className: 'checklist-file-meta small muted',
          textContent: `Consegnato in forma cartacea${upload.reviewed_at ? ` il ${formatDateTime(upload.reviewed_at)}` : ''}`,
        }),
      );
      if (upload.review_note) {
        itemChildren.push(
          el(
            'div',
            { className: 'callout callout-neutral small', role: 'note' },
            el('strong', { textContent: 'Nota: ' }),
            el('span', { textContent: upload.review_note }),
          ),
        );
      }
    }

    if (upload && !isPaperDelivered && upload.file_path) {
      itemChildren.push(
        el(
          'div',
          { className: 'checklist-file-meta small muted' },
          el('span', { className: 'checklist-filename', textContent: upload.file_name }),
          el('span', {
            textContent: `· ${formatBytes(upload.file_size_bytes)} · Caricato il ${formatDateTime(upload.uploaded_at)}`,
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

    if (upload && !isPaperDelivered && upload.file_path) {
      const viewBtn = el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        textContent: 'Visualizza file',
        onClick: async () => {
          viewBtn.disabled = true;
          viewBtn.textContent = 'Apertura...';
          try {
            const signedUrl = await createDocumentSignedUrl(upload.file_path);
            openExternalUrlWithFallback(signedUrl, fallbackSlot, `Apri ${upload.file_name}`);
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(loadEvents));
            } else {
              showToast(err?.message || 'Impossibile aprire il file.', 'danger');
            }
          } finally {
            if (viewBtn.isConnected) {
              viewBtn.disabled = false;
              viewBtn.textContent = 'Visualizza file';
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
          textContent: 'Approvato (bloccato)',
        }),
      );
    } else if (isPaperDelivered) {
      actionsRow.appendChild(
        el('span', {
          className: 'lock-notice small',
          textContent: 'Consegnato in forma cartacea (confermato)',
        }),
      );
    } else if (isDeclined) {
      actionsRow.appendChild(
        el('span', {
          className: 'muted small',
          textContent: 'Partecipazione rifiutata — caricamento disabilitato',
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
            showToast(`File "${savedUpload.file_name}" caricato.`, 'success');
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              setStatus(renderPausedBanner(loadEvents));
            } else {
              const message = err?.message || 'Impossibile caricare il documento.';
              errorByReqKey.set(reqKey, message);
              showToast(message, 'danger');
              if (/approved|approvat|paper|cartace/i.test(message)) {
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
            ? 'Caricamento...'
            : upload
              ? 'Sostituisci file'
              : 'Carica file',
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
          el('span', { className: 'kv-label', textContent: 'Pagamento' }),
          statusBadge('Nessun pagamento', 'neutral'),
        ),
        el('p', {
          className: 'muted small no-margin',
          textContent: 'Nessun pagamento richiesto per questo evento.',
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
    const methodLabel = PAYMENT_METHOD_LABELS[method] || method || 'Pagamento';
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
          el('span', { className: 'kv-label', textContent: 'Pagamento' }),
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
        ? `Pagamento confermato il ${formatDateTime(ev.payment.marked_at)}.`
        : 'Pagamento confermato.';
      children.push(
        el(
          'div',
          { className: 'callout callout-success small', role: 'status' },
          el('span', { textContent: confirmedText }),
        ),
      );
    } else if (payStatus === 'pending') {
      const pendingText = ev.payment?.member_marked_pending_at
        ? `Segnalato come pagato — in attesa di conferma dell'admin (${formatDateTime(ev.payment.member_marked_pending_at)}).`
        : "Segnalato come pagato — in attesa di conferma dell'admin.";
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
          el('strong', { textContent: "Nota dell'admin: " }),
          el('span', { textContent: ev.payment.note }),
        ),
      );
    }

    const isDeclined = ev.participationResponse === 'not_attending';

    if (payStatus !== 'paid' && instructions && !isDeclined) {
      const paymentId = ev.payment?.id || null;
      const isMarking = Boolean(paymentId && markingPaymentIds.has(paymentId));

      const makeMarkPaidButton = (variantClass = 'btn-secondary') => {
        if (!paymentId || payStatus !== 'to_pay') return null;
        return el('button', {
          type: 'button',
          className: `btn ${variantClass} btn-sm`,
          disabled: isMarking,
          textContent: isMarking ? 'Aggiornamento...' : 'Ho pagato',
          onClick: async () => {
            if (markingPaymentIds.has(paymentId)) return;
            markingPaymentIds.add(paymentId);
            renderList();

            try {
              const updatedPayment = await markPaymentPendingByMember(paymentId);
              ev.payment = updatedPayment;
              showToast("Segnalato come pagato — in attesa di conferma dell'admin.", 'success');
            } catch (err) {
              if (isBackendUnavailableError(err)) {
                setStatus(renderPausedBanner(loadEvents));
              } else {
                const message = err?.message || 'Impossibile aggiornare lo stato del pagamento.';
                showToast(message, 'danger');
                if (/forbidden|transition|status|consentit/i.test(message)) {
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
              textContent: 'Paga con PayPal',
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
                el('span', { className: 'kv-label', textContent: 'Causale / Riferimento' }),
                el('span', {
                  className: 'kv-value mono',
                  textContent: instructions.reference,
                }),
              ),
              createCopyButton('Copia causale', instructions.reference),
            ),
          );
          instructionsBox.appendChild(
            el('p', {
              className: 'muted small no-margin',
              textContent:
                "Inserisci questa causale nelle note del pagamento PayPal per facilitare la conferma dell'admin.",
            }),
          );
        }
      } else if (method === 'iban') {
        instructionsBox.appendChild(
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-label', textContent: 'Intestatario' }),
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
              ? createCopyButton('Copia IBAN', instructions.ibanRaw || instructions.ibanFormatted)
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
                el('span', { className: 'kv-label', textContent: 'Causale' }),
                el('span', {
                  className: 'kv-value mono',
                  textContent: instructions.reference,
                }),
              ),
              createCopyButton('Copia causale', instructions.reference),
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
            textContent: `Versa ${amountText} (${currency}) di persona all'amministratore del gruppo. L'amministratore segnerà il pagamento come Pagato una volta ricevuto.`,
          }),
        );
      } else if (method === 'all') {
        const optionEntries = [];

        if (instructions.paypalUrl) {
          const paypalContent = [];
          const paypalActions = el('div', { className: 'row-wrap' });
          paypalActions.appendChild(
            el('a', {
              href: instructions.paypalUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              className: 'btn btn-primary btn-sm',
              textContent: 'Paga con PayPal',
            }),
          );
          if (instructions.reference) {
            paypalActions.appendChild(createCopyButton('Copia causale', instructions.reference));
          }
          paypalContent.push(paypalActions);
          if (instructions.reference) {
            paypalContent.push(
              el(
                'div',
                { className: 'kv-item' },
                el('span', { className: 'kv-label', textContent: 'Causale per PayPal' }),
                el('span', { className: 'kv-value mono', textContent: instructions.reference }),
              ),
            );
          }
          optionEntries.push({ title: 'PayPal', content: paypalContent });
        }

        if (instructions.ibanRaw || instructions.ibanFormatted) {
          const ibanContent = [
            el(
              'div',
              { className: 'kv-item' },
              el('span', { className: 'kv-label', textContent: 'Intestatario' }),
              el('span', {
                className: 'kv-value',
                textContent: instructions.ibanHolder || '—',
              }),
            ),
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
              createCopyButton('Copia IBAN', instructions.ibanRaw || instructions.ibanFormatted),
            ),
          ];
          if (instructions.reference) {
            ibanContent.push(
              el(
                'div',
                { className: 'payment-detail-row' },
                el(
                  'div',
                  { className: 'kv-item grow' },
                  el('span', { className: 'kv-label', textContent: 'Causale' }),
                  el('span', {
                    className: 'kv-value mono',
                    textContent: instructions.reference,
                  }),
                ),
                createCopyButton('Copia causale', instructions.reference),
              ),
            );
          }
          optionEntries.push({ title: 'Bonifico bancario (IBAN)', content: ibanContent });
        }

        const hasDigitalOption = optionEntries.length > 0;
        optionEntries.push({
          title: 'Di persona / Contanti',
          content: [
            el('p', {
              className: 'muted small no-margin',
              textContent: hasDigitalOption
                ? `Puoi anche versare ${amountText} (${currency}) di persona all'amministratore del gruppo.`
                : `Versa ${amountText} (${currency}) di persona all'amministratore del gruppo.`,
            }),
          ],
        });

        if (optionEntries.length > 1) {
          instructionsBox.appendChild(
            el('p', {
              className: 'muted small no-margin',
              textContent: 'Scegli il metodo di pagamento che preferisci tra quelli disponibili:',
            }),
          );
        }

        optionEntries.forEach((entry, index) => {
          const titleText =
            optionEntries.length > 1 ? `${index + 1}. ${entry.title}` : entry.title;
          instructionsBox.appendChild(
            el(
              'div',
              { className: 'payment-option-block stack-sm' },
              el('span', { className: 'payment-option-title', textContent: titleText }),
              entry.content,
            ),
          );
        });

        const markBtn = makeMarkPaidButton('btn-primary');
        if (markBtn) {
          instructionsBox.appendChild(
            el(
              'div',
              { className: 'stack-sm' },
              el('div', { className: 'row-wrap' }, markBtn),
              el('p', {
                className: 'muted small no-margin',
                textContent:
                  "Dopo aver pagato con uno dei metodi sopra indicati, clicca su «Ho pagato» per avvisare l'amministratore.",
              }),
            ),
          );
        }
      }

      children.push(instructionsBox);
    }

    return el('div', { className: 'payment-box stack-sm section-divider' }, children);
  };

  const saveParticipationChoice = async (ev, nextResponse) => {
    if (!profile?.id || savingParticipationIds.has(ev.id)) return;
    if (ev.participationResponse === nextResponse) return;

    savingParticipationIds.add(ev.id);
    renderList();

    try {
      const updated = await updateMemberParticipation({
        eventId: ev.id,
        memberId: profile.id,
        response: nextResponse,
      });
      ev.participationResponse = updated?.participation_response || nextResponse;
      ev.participationRespondedAt =
        updated?.participation_responded_at || new Date().toISOString();
      showToast(
        nextResponse === 'attending'
          ? 'Partecipazione confermata: Partecipo.'
          : 'Hai indicato che non parteciperai a questo evento.',
        'success',
      );
    } catch (err) {
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(loadEvents));
      } else {
        showToast(err?.message || 'Impossibile aggiornare la tua partecipazione.', 'danger');
      }
    } finally {
      savingParticipationIds.delete(ev.id);
      renderList();
    }
  };

  const confirmDeclineParticipation = (ev) => {
    const hasActivity =
      (ev.uploads ?? []).length > 0 ||
      ev.payment?.status === 'pending' ||
      ev.payment?.status === 'paid';

    if (!hasActivity) {
      void saveParticipationChoice(ev, 'not_attending');
      return;
    }

    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: 'Conferma Non partecipo',
      onClick: async () => {
        closeModal();
        await saveParticipationChoice(ev, 'not_attending');
      },
    });

    openModal({
      title: 'Conferma rinuncia alla partecipazione',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Vuoi indicare che non parteciperai all'evento "${ev.title}"?`,
        }),
        el('p', {
          className: 'muted small no-margin',
          textContent:
            'I documenti eventualmente già caricati e i pagamenti già registrati resteranno conservati nello storico, ma non riceverai email di scadenza o follow-up.',
        }),
      ),
      actions: [
        { label: 'Annulla', variant: 'secondary', onClick: closeModal },
        confirmBtn,
      ],
    });
  };

  const renderParticipationChoiceSection = (ev) => {
    const currentResponse = ev.participationResponse || 'pending';
    const isSaving = savingParticipationIds.has(ev.id);
    const isArchived = Boolean(ev.is_archived);

    const children = [
      el(
        'div',
        { className: 'row-between' },
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'kv-label', textContent: 'La tua partecipazione' }),
          renderParticipationResponseBadge(currentResponse),
        ),
        ev.participationRespondedAt
          ? el('span', {
              className: 'muted small',
              textContent: `Aggiornato il ${formatDateTime(ev.participationRespondedAt)}`,
            })
          : null,
      ),
    ];

    if (isArchived) {
      children.push(
        el('p', {
          className: 'muted small no-margin',
          textContent: 'Evento archiviato: la scelta di partecipazione non è più modificabile.',
        }),
      );
    } else {
      children.push(
        el(
          'div',
          { className: 'row-wrap' },
          el('button', {
            type: 'button',
            className: `btn btn-sm ${currentResponse === 'attending' ? 'participation-btn-selected-yes' : 'btn-secondary'}`,
            disabled: isSaving,
            ariaPressed: currentResponse === 'attending' ? 'true' : 'false',
            textContent:
              isSaving && currentResponse !== 'attending' ? 'Salvataggio...' : 'Partecipo',
            onClick: () => void saveParticipationChoice(ev, 'attending'),
          }),
          el('button', {
            type: 'button',
            className: `btn btn-sm ${currentResponse === 'not_attending' ? 'participation-btn-selected-no' : 'btn-secondary'}`,
            disabled: isSaving,
            ariaPressed: currentResponse === 'not_attending' ? 'true' : 'false',
            textContent:
              isSaving && currentResponse !== 'not_attending'
                ? 'Salvataggio...'
                : 'Non partecipo',
            onClick: () => confirmDeclineParticipation(ev),
          }),
        ),
      );
    }

    if (currentResponse === 'pending') {
      children.push(
        el(
          'div',
          { className: 'callout callout-warning small', role: 'status' },
          el('span', {
            textContent:
              'Indica se parteciperai a questo evento cliccando su «Partecipo» o «Non partecipo».',
          }),
        ),
      );
    } else if (currentResponse === 'not_attending') {
      children.push(
        el(
          'div',
          { className: 'callout callout-neutral small', role: 'status' },
          el('span', {
            textContent: isArchived
              ? 'Hai indicato che non avresti partecipato a questo evento.'
              : 'Hai indicato che non parteciperai a questo evento. Non è richiesto caricare documenti o effettuare pagamenti; puoi cambiare scelta cliccando su «Partecipo».',
          }),
        ),
      );
    }

    return el('div', { className: 'participation-box stack-sm' }, children);
  };

  const renderEventCard = (ev) => {
    const participation = evaluateMemberParticipation({
      event: ev,
      requirements: ev.requirements,
      uploadByReqId: ev.uploadByReqId,
      payment: ev.payment,
      participationResponse: ev.participationResponse,
    });
    const isDeclined = ev.participationResponse === 'not_attending';

    const docsSectionChildren = [
      el(
        'div',
        { className: 'row-between' },
        el('h3', { className: 'section-subtitle', textContent: 'Documenti' }),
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
          textContent: 'Nessun documento richiesto per questo evento.',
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
            ev.is_archived ? statusBadge('Archiviato', 'neutral') : null,
            renderDeadlineBadge(ev.deadline),
            !isDeclined ? renderMemberPaymentBadge(ev) : null,
            renderParticipationBadge(participation),
          ),
        ),
        ev.event_date
          ? el('p', {
              className: 'small event-date-line',
              textContent: `Data di svolgimento: ${formatEventDate(ev.event_date, ev.event_time)}`,
            })
          : null,
        el('p', {
          className: 'muted small event-deadline-line',
          textContent: `Scadenza documenti e pagamento: ${formatDateTime(ev.deadline)}`,
        }),
        ev.description
          ? el('p', { className: 'pre-wrap small muted', textContent: ev.description })
          : null,
      ),
      renderParticipationChoiceSection(ev),
      el('div', { className: 'stack-sm section-divider' }, docsSectionChildren),
      renderPaymentSection(ev),
    );
  };

  const renderList = () => {
    clearElement(listSlot);

    if (loading) {
      listSlot.appendChild(
        el('div', { className: 'empty-state', textContent: 'Caricamento dei tuoi eventi...' }),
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
          textContent: 'Non sei ancora assegnato ad alcun evento.',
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
            'Nessun evento attivo assegnato. Attiva "Mostra eventi archiviati" in alto per visualizzare gli eventi passati.',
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
        setStatus(renderErrorBanner(err?.message || 'Impossibile caricare i tuoi eventi.', loadEvents));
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
        el('h1', { className: 'page-title', textContent: 'I miei eventi' }),
        el('p', {
          className: 'muted small',
          textContent:
            'Indica la tua partecipazione, carica i documenti richiesti e controlla lo stato dei pagamenti.',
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
