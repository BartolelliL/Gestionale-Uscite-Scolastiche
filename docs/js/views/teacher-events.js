import { getTeacherEventDetail, listTeacherEvents } from '../api.js';
import { evaluateMemberParticipation } from '../participation.js';
import {
  renderDeadlineBadge,
  renderErrorBanner,
  renderParticipationBadge,
  renderParticipationResponseBadge,
  renderPausedBanner,
  renderUploadStatusBadge,
  statusBadge,
} from '../ui.js';
import {
  clearElement,
  el,
  formatCents,
  formatDateTime,
  formatEventDate,
  isBackendUnavailableError,
} from '../utils.js';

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

function pluralize(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function renderPaymentSummaryBadge(ev) {
  if (!ev?.payment_enabled) {
    return statusBadge('Gratuito', 'neutral');
  }
  const methodLabel = PAYMENT_METHOD_LABELS[ev.payment_method] || 'Pagamento';
  const amountLabel = formatCents(ev.payment_amount_cents, ev.payment_currency);
  return statusBadge(`${methodLabel} · ${amountLabel}`, 'info');
}

export function renderTeacherEventsView() {
  const root = el('div', { className: 'stack-lg' });

  let events = [];
  let activeTab = 'active';
  let loading = true;
  let hasLoaded = false;
  let loadFailed = false;
  let loadGen = 0;

  const statusSlot = el('div', { className: 'stack-sm' });
  const tabsSlot = el('div');
  const listSlot = el('div', { className: 'stack' });

  const setStatus = (node) => {
    clearElement(statusSlot);
    if (node) statusSlot.appendChild(node);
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
              ? 'Nessun evento attivo al momento.'
              : 'Nessun evento archiviato.',
        }),
      );
      return;
    }

    const listEl = el('div', { className: 'event-list' });

    for (const ev of visible) {
      const encodedId = encodeURIComponent(ev.id);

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

      if (ev.payment_enabled) {
        pills.push(
          statusBadge(
            `Pagamenti: ${ev.paidCount} pagati · ${ev.unpaidCount} da pagare`,
            ev.unpaidCount === 0 && ev.paidCount > 0 ? 'success' : 'neutral',
          ),
        );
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
                  href: `#/teacher/events/${encodedId}`,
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
                href: `#/teacher/events/${encodedId}`,
                className: 'btn btn-primary btn-sm',
                textContent: 'Apri elenco studenti',
              }),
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

  const loadEvents = async () => {
    const gen = ++loadGen;
    loading = true;
    loadFailed = false;
    setStatus(null);
    renderEventsList();

    try {
      const data = await listTeacherEvents();
      if (gen !== loadGen) return;
      events = data;
      hasLoaded = true;
    } catch (err) {
      if (gen !== loadGen) return;
      loadFailed = true;
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(loadEvents));
      } else {
        setStatus(renderErrorBanner(err?.message || 'Impossibile caricare gli eventi.', loadEvents));
      }
    } finally {
      if (gen !== loadGen) return;
      loading = false;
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
        el('h1', { className: 'page-title', textContent: 'Eventi (sola lettura)' }),
        el('p', {
          className: 'muted small',
          textContent:
            'Consulta la lista completa degli studenti con lo stato di partecipazione, consegna dei documenti e pagamenti.',
        }),
      ),
    ),
    statusSlot,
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

  void loadEvents();
  return root;
}

export function renderTeacherEventDetailView({ eventId } = {}) {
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
              href: '#/teacher',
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
          el('p', { className: 'muted', textContent: 'Questo evento non esiste oppure non è disponibile.' }),
          el(
            'div',
            { className: 'row' },
            el('a', {
              href: '#/teacher',
              className: 'btn btn-primary',
              textContent: 'Torna agli eventi',
            }),
          ),
        ),
      );
      return;
    }

    const { event, eventMembers, requirements, uploads, payments, students } = detail;
    const studentById = new Map((students ?? []).map((s) => [s.id, s]));
    const paymentByStudent = new Map((payments ?? []).map((p) => [p.member_id, p]));
    const uploadsByStudent = new Map();
    for (const upload of uploads ?? []) {
      const bucket = uploadsByStudent.get(upload.member_id) ?? [];
      bucket.push(upload);
      uploadsByStudent.set(upload.member_id, bucket);
    }

    headerSlot.appendChild(
      el(
        'div',
        { className: 'page-header' },
        el(
          'div',
          { className: 'stack-sm' },
          el('a', {
            href: '#/teacher',
            className: 'btn btn-ghost btn-sm',
            textContent: '← Torna agli eventi',
          }),
          el(
            'div',
            { className: 'row-wrap' },
            el('h1', { className: 'page-title', textContent: event.title }),
            statusBadge('Sola lettura', 'neutral'),
            event.is_archived ? statusBadge('Archiviato', 'neutral') : null,
            renderDeadlineBadge(event.deadline),
          ),
        ),
      ),
    );

    const rows = (eventMembers ?? [])
      .map((em) => {
        const student = studentById.get(em.member_id);
        const studentUploads = uploadsByStudent.get(em.member_id) ?? [];
        const uploadByReqId = new Map(studentUploads.map((u) => [u.requirement_id, u]));
        const payment = paymentByStudent.get(em.member_id) ?? null;
        const participationResponse = em.participation_response || 'pending';
        const participation = evaluateMemberParticipation({
          event,
          requirements,
          uploadByReqId,
          payment,
          participationResponse,
        });
        const isDeclined = participationResponse === 'not_attending';
        const missingRequiredCount = isDeclined ? 0 : participation.missingDocuments.length;
        const isUnpaid = isDeclined
          ? false
          : event.payment_enabled
            ? payment?.status !== 'paid'
            : Boolean(payment && payment.status !== 'paid');

        return {
          studentId: em.member_id,
          fullName: student?.full_name || student?.email || em.member_id,
          email: student?.email || '',
          isActive: student ? student.is_active !== false : true,
          participationResponse,
          participation,
          uploadByReqId,
          payment,
          isDeclined,
          missingRequiredCount,
          isUnpaid,
        };
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName));

    const attendingCount = rows.filter((r) => r.participationResponse === 'attending').length;
    const notAttendingCount = rows.filter((r) => r.participationResponse === 'not_attending').length;
    const pendingResponseCount = rows.filter((r) => r.participationResponse === 'pending').length;
    const confirmedCount = rows.filter((r) => r.participation.confirmed).length;
    const notConfirmedCount = rows.filter((r) => !r.isDeclined && !r.participation.confirmed).length;
    const studentsMissingDocs = rows.filter((r) => r.missingRequiredCount > 0).length;
    const totalMissingDocs = rows.reduce((sum, r) => sum + r.missingRequiredCount, 0);
    const activePaymentRows = rows.filter((r) => !r.isDeclined);
    const paidCount = event.payment_enabled
      ? rows.filter((r) => r.payment?.status === 'paid').length
      : 0;
    const unpaidCount = event.payment_enabled
      ? rows.filter((r) => r.isUnpaid).length
      : 0;

    const infoCard = el(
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
          el('span', { className: 'kv-label', textContent: 'Pagamento previsto' }),
          el('span', {
            className: 'kv-value',
            textContent: event.payment_enabled
              ? `${PAYMENT_METHOD_LABELS[event.payment_method] || event.payment_method} · ${formatCents(event.payment_amount_cents, event.payment_currency)}`
              : 'Nessun pagamento richiesto',
          }),
        ),
        el(
          'div',
          { className: 'kv-item' },
          el('span', { className: 'kv-label', textContent: 'Documenti richiesti' }),
          el('span', {
            className: 'kv-value',
            textContent:
              requirements.length === 0
                ? 'Nessuno'
                : `${requirements.length} totali (${requirements.filter((r) => r.is_required).length} obbligatori)`,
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
        : null,
    );

    const statsStrip = el(
      'div',
      { className: 'stats-strip' },
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Studenti' }),
        el('span', { className: 'stat-value', textContent: String(rows.length) }),
        el('span', {
          className: 'stat-sub',
          textContent: `${attendingCount} sì · ${notAttendingCount} no · ${pendingResponseCount} in attesa`,
        }),
      ),
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Confermati' }),
        el('span', { className: 'stat-value', textContent: String(confirmedCount) }),
        el('span', {
          className: 'stat-sub',
          textContent: `${notConfirmedCount} non confermati`,
        }),
      ),
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Doc. obbligatori mancanti' }),
        el('span', { className: 'stat-value', textContent: String(totalMissingDocs) }),
        el('span', {
          className: 'stat-sub',
          textContent: `${pluralize(studentsMissingDocs, 'studente', 'studenti')} con mancanti`,
        }),
      ),
      el(
        'div',
        { className: 'stat-card' },
        el('span', { className: 'stat-label', textContent: 'Pagamenti confermati' }),
        el('span', {
          className: 'stat-value',
          textContent: event.payment_enabled
            ? `${paidCount} / ${activePaymentRows.length}`
            : 'N/D',
        }),
        el('span', {
          className: 'stat-sub',
          textContent: event.payment_enabled
            ? `${unpaidCount} da saldare`
            : 'Evento gratuito',
        }),
      ),
    );

    const filterOptions = [
      { id: 'all', label: `Tutti (${rows.length})` },
      { id: 'attending', label: `Partecipano (${attendingCount})` },
      { id: 'not_attending', label: `Non partecipano (${notAttendingCount})` },
      { id: 'pending_response', label: `Senza risposta (${pendingResponseCount})` },
      { id: 'confirmed', label: `Confermati (${confirmedCount})` },
      { id: 'not_confirmed', label: `Non confermati (${notConfirmedCount})` },
      { id: 'missing_docs', label: `Documenti mancanti (${studentsMissingDocs})` },
      { id: 'unpaid', label: `Non pagati (${unpaidCount})` },
    ];

    const filterBarSlot = el('div');
    const listSlot = el('div', { className: 'stack' });

    const renderStudents = () => {
      clearElement(filterBarSlot);
      filterBarSlot.appendChild(
        el(
          'div',
          { className: 'filter-bar', role: 'group', ariaLabel: 'Filtra studenti' },
          filterOptions.map((opt) =>
            el('button', {
              type: 'button',
              className: `filter-pill${activeFilter === opt.id ? ' active' : ''}`,
              ariaPressed: activeFilter === opt.id ? 'true' : 'false',
              textContent: opt.label,
              onClick: () => {
                activeFilter = opt.id;
                renderStudents();
              },
            }),
          ),
        ),
      );

      clearElement(listSlot);

      let filtered = rows;
      if (activeFilter === 'attending') {
        filtered = rows.filter((r) => r.participationResponse === 'attending');
      } else if (activeFilter === 'not_attending') {
        filtered = rows.filter((r) => r.participationResponse === 'not_attending');
      } else if (activeFilter === 'pending_response') {
        filtered = rows.filter((r) => r.participationResponse === 'pending');
      } else if (activeFilter === 'confirmed') {
        filtered = rows.filter((r) => r.participation.confirmed);
      } else if (activeFilter === 'not_confirmed') {
        filtered = rows.filter((r) => !r.isDeclined && !r.participation.confirmed);
      } else if (activeFilter === 'missing_docs') {
        filtered = rows.filter((r) => r.missingRequiredCount > 0);
      } else if (activeFilter === 'unpaid') {
        filtered = rows.filter((r) => r.isUnpaid);
      }

      if (rows.length === 0) {
        listSlot.appendChild(
          el('div', {
            className: 'empty-state',
            textContent: 'Nessuno studente è assegnato a questo evento.',
          }),
        );
        return;
      }

      if (filtered.length === 0) {
        listSlot.appendChild(
          el('div', {
            className: 'empty-state',
            textContent: 'Nessuno studente corrisponde al filtro selezionato.',
          }),
        );
        return;
      }

      const cards = el('div', { className: 'stack' });
      for (const row of filtered) {
        const paymentBadge = event.payment_enabled || row.payment
          ? (() => {
              const pStatus = row.payment?.status || 'to_pay';
              const pMeta = PAYMENT_STATUS_META[pStatus] || PAYMENT_STATUS_META.to_pay;
              return statusBadge(`Pagamento: ${pMeta.label}`, pMeta.variant);
            })()
          : statusBadge('Nessun pagamento', 'neutral');

        const docsNode =
          requirements.length === 0
            ? el('p', {
                className: 'muted small no-margin',
                textContent: 'Nessun documento richiesto per questo evento.',
              })
            : el(
                'div',
                { className: 'teacher-doc-grid' },
                requirements.map((req) => {
                  const upload = row.uploadByReqId.get(req.id) ?? null;
                  return el(
                    'div',
                    { className: 'teacher-doc-item' },
                    el(
                      'div',
                      { className: 'row-wrap' },
                      el('span', { className: 'checklist-name small', textContent: req.name }),
                      req.is_required
                        ? statusBadge('Obbligatorio', 'info')
                        : statusBadge('Opzionale', 'neutral'),
                    ),
                    renderUploadStatusBadge(upload, req.is_required),
                  );
                }),
              );

        cards.appendChild(
          el(
            'article',
            { className: 'teacher-student-card stack-sm' },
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
              ),
              el(
                'div',
                { className: 'row-wrap' },
                renderParticipationResponseBadge(row.participationResponse),
                !row.isDeclined ? renderParticipationBadge(row.participation) : null,
                paymentBadge,
              ),
            ),
            docsNode,
          ),
        );
      }

      listSlot.appendChild(cards);
    };

    renderStudents();

    const studentsCard = el(
      'section',
      { className: 'card stack' },
      el(
        'div',
        { className: 'row-between' },
        el('h2', { className: 'card-title', textContent: 'Elenco studenti' }),
        statusBadge(pluralize(rows.length, 'studente', 'studenti'), 'neutral'),
      ),
      statsStrip,
      filterBarSlot,
      listSlot,
    );

    contentSlot.append(infoCard, studentsCard);
  };

  const loadDetail = async () => {
    const gen = ++loadGen;
    setStatus(null);
    clearElement(headerSlot);
    clearElement(contentSlot);
    headerSlot.appendChild(
      el(
        'div',
        { className: 'page-header' },
        el('a', { href: '#/teacher', className: 'btn btn-ghost btn-sm', textContent: '← Torna agli eventi' }),
      ),
    );
    contentSlot.appendChild(
      el('div', { className: 'empty-state', textContent: "Caricamento elenco studenti..." }),
    );

    try {
      const detail = await getTeacherEventDetail(eventId);
      if (gen !== loadGen) return;
      renderDetail(detail);
    } catch (err) {
      if (gen !== loadGen) return;
      clearElement(contentSlot);
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(loadDetail));
      } else {
        setStatus(renderErrorBanner(err?.message || "Impossibile caricare i dettagli dell'evento.", loadDetail));
      }
    }
  };

  root.append(headerSlot, statusSlot, contentSlot);
  void loadDetail();
  return root;
}
