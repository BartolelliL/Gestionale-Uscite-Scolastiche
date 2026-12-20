import { CONFIG } from '../config.js';
import { clearElement, deadlineState, el, sanitizeHref } from './utils.js';

const BADGE_VARIANTS = new Set(['neutral', 'info', 'success', 'warning', 'danger']);

let activeModalKeydownHandler = null;
let previousFocusElement = null;

function normalizeVariant(variant) {
  if (variant === 'error') return 'danger';
  return BADGE_VARIANTS.has(variant) ? variant : 'neutral';
}

export function statusBadge(label, variant = 'neutral') {
  const safeVariant = normalizeVariant(variant);
  return el('span', {
    className: `badge badge-${safeVariant}`,
    textContent: label,
  });
}

export function showToast(message, variant = 'info') {
  const root = document.getElementById('toast-root');
  if (!root) return;

  const safeVariant = normalizeVariant(variant);
  const toast = el('div', { className: `toast toast-${safeVariant}`, role: 'status' });
  const text = el('span', { textContent: String(message ?? '') });

  let timerId = null;
  const dismiss = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    toast.remove();
  };

  const closeBtn = el('button', {
    type: 'button',
    className: 'toast-close',
    ariaLabel: 'Chiudi notifica',
    textContent: '×',
    onClick: dismiss,
  });

  toast.append(text, closeBtn);

  while (root.children.length >= 4) {
    root.firstElementChild?.remove();
  }

  root.appendChild(toast);
  timerId = setTimeout(dismiss, 4500);
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const helper = el('textarea', {
    className: 'sr-only',
    ariaHidden: 'true',
    tabIndex: -1,
    value: text,
  });
  document.body.appendChild(helper);
  helper.select();
  const ok = document.execCommand('copy');
  helper.remove();
  if (!ok) {
    throw new Error('Accesso agli appunti non disponibile.');
  }
}

export function createCopyButton(label, textToCopy) {
  let resetTimer = null;
  const button = el('button', {
    type: 'button',
    className: 'btn btn-secondary btn-sm',
    textContent: label,
    onClick: async () => {
      try {
        await copyText(String(textToCopy ?? ''));
        button.textContent = 'Copiato!';
        showToast('Copiato negli appunti.', 'success');
        if (resetTimer !== null) clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          button.textContent = label;
          resetTimer = null;
        }, 1800);
      } catch {
        showToast('Impossibile copiare automaticamente. Copia il testo manualmente.', 'warning');
      }
    },
  });

  return button;
}

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (root) {
    clearElement(root);
  }
  if (activeModalKeydownHandler) {
    document.removeEventListener('keydown', activeModalKeydownHandler);
    activeModalKeydownHandler = null;
  }
  if (previousFocusElement && typeof previousFocusElement.focus === 'function' && previousFocusElement.isConnected) {
    previousFocusElement.focus();
  }
  previousFocusElement = null;
}

export function openModal({ title, body, actions = [] }) {
  closeModal();

  const root = document.getElementById('modal-root');
  if (!root) return null;

  previousFocusElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const titleNode = el('h2', {
    id: 'modal-dialog-title',
    className: 'modal-title',
    textContent: title || '',
  });

  const closeBtn = el('button', {
    type: 'button',
    className: 'btn btn-ghost btn-sm modal-close',
    ariaLabel: 'Chiudi finestra',
    textContent: '×',
    onClick: closeModal,
  });

  const header = el('div', { className: 'modal-header' }, titleNode, closeBtn);

  const bodyNode = el('div', { className: 'modal-body' });
  if (typeof body === 'string') {
    bodyNode.appendChild(el('p', { textContent: body }));
  } else if (Array.isArray(body)) {
    for (const item of body) {
      if (item) bodyNode.appendChild(typeof item === 'string' ? el('p', { textContent: item }) : item);
    }
  } else if (body) {
    bodyNode.appendChild(body);
  }

  const actionNodes = actions.map((action) => {
    if (action && typeof action === 'object' && 'nodeType' in action) {
      return action;
    }
    const variant = action?.variant || 'secondary';
    return el('button', {
      type: action?.type || 'button',
      className: `btn btn-${variant}`,
      disabled: Boolean(action?.disabled),
      textContent: action?.label || 'OK',
      onClick: action?.onClick,
    });
  });

  const footer =
    actionNodes.length > 0 ? el('div', { className: 'modal-actions' }, actionNodes) : null;

  const dialog = el(
    'div',
    {
      className: 'modal-dialog',
      role: 'dialog',
      ariaModal: 'true',
      ariaLabelledby: 'modal-dialog-title',
    },
    header,
    bodyNode,
    footer,
  );

  const backdrop = el(
    'div',
    {
      className: 'modal-backdrop',
      onClick: (event) => {
        if (event.target === backdrop) {
          closeModal();
        }
      },
    },
    dialog,
  );

  activeModalKeydownHandler = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal();
    }
  };
  document.addEventListener('keydown', activeModalKeydownHandler);

  root.appendChild(backdrop);
  closeBtn.focus();
  return dialog;
}

export function showCredentialModal({ title, email, password, subtitle = '' }) {
  const safeEmail = String(email ?? '');
  const safePassword = String(password ?? '');

  const parts = [];
  if (subtitle) {
    parts.push(el('p', { className: 'muted small', textContent: subtitle }));
  }

  parts.push(
    el(
      'div',
      { className: 'banner banner-warning small' },
      el('span', {
        textContent:
          'Avviso importante: questa password generata viene mostrata una sola volta e non potrà più essere recuperata dopo aver chiuso questa finestra.',
      }),
    ),
  );

  parts.push(
    el(
      'div',
      { className: 'credential-box' },
      el(
        'div',
        { className: 'credential-row' },
        el('span', { className: 'credential-label', textContent: 'Email' }),
        el('span', { className: 'credential-value', textContent: safeEmail }),
      ),
      el(
        'div',
        { className: 'credential-row' },
        el('span', { className: 'credential-label', textContent: 'Password' }),
        el('span', { className: 'credential-value', textContent: safePassword }),
      ),
    ),
  );

  parts.push(
    el(
      'div',
      { className: 'row-wrap' },
      createCopyButton('Copia password', safePassword),
      createCopyButton(
        'Copia email e password',
        `Email: ${safeEmail}\nPassword: ${safePassword}`,
      ),
    ),
  );

  openModal({
    title: title || 'Credenziali membro',
    body: parts,
    actions: [
      {
        label: 'Chiudi',
        variant: 'primary',
        onClick: closeModal,
      },
    ],
  });
}

function renderActionBanner(message, variant, onRetry) {
  const safeVariant = normalizeVariant(variant);
  const children = [el('span', { textContent: String(message ?? '') })];

  if (typeof onRetry === 'function') {
    const retryBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-sm',
      textContent: 'Riprova',
      onClick: async () => {
        if (retryBtn.disabled) return;
        retryBtn.disabled = true;
        retryBtn.textContent = 'Nuovo tentativo...';
        try {
          await onRetry();
        } finally {
          if (retryBtn.isConnected) {
            retryBtn.disabled = false;
            retryBtn.textContent = 'Riprova';
          }
        }
      },
    });
    children.push(retryBtn);
  }

  return el('div', { className: `banner banner-${safeVariant}`, role: 'alert' }, children);
}

export function renderPausedBanner(onRetry) {
  return renderActionBanner(
    "Servizio temporaneamente non disponibile — il database gratuito potrebbe essere in pausa dopo 7 giorni di inattività. Chiedi all'amministratore di riattivarlo nella dashboard di Supabase, poi riprova.",
    'warning',
    onRetry,
  );
}

export function renderErrorBanner(message, onRetry) {
  return renderActionBanner(message || 'Si è verificato un errore.', 'danger', onRetry);
}

export function renderSetupNotice() {
  return el(
    'div',
    { className: 'auth-shell' },
    el(
      'div',
      { className: 'card auth-card stack' },
      el('h1', { className: 'page-title', textContent: CONFIG.APP_NAME }),
      el(
        'div',
        { className: 'banner banner-info' },
        el('span', {
          textContent:
            'Configurazione frontend richiesta: imposta SUPABASE_URL e SUPABASE_PUBLIC_KEY in docs/config.js.',
        }),
      ),
      el('p', {
        className: 'muted small no-margin',
        textContent:
          'Inserisci in docs/config.js solo la chiave pubblica (Publishable/anon — vedi README.md). Non salvare mai chiavi Secret o service_role nel repository.',
      }),
    ),
  );
}

export function renderLayout({ profile, activeRoute, onSignOut }, contentNode) {
  const role = profile?.role || 'member';
  const isAdmin = role === 'admin';
  const isTeacher = role === 'teacher';
  const isAdminEventRoute =
    activeRoute === 'admin-events' ||
    activeRoute === 'admin-event-form' ||
    activeRoute === 'admin-event-detail';
  const isTeacherEventRoute =
    activeRoute === 'teacher-events' || activeRoute === 'teacher-event-detail';

  const navLinks = [];
  let brandHref = '#/dashboard';
  let roleBadge = statusBadge('Studente', 'neutral');

  if (isAdmin) {
    brandHref = '#/admin';
    roleBadge = statusBadge('Admin', 'info');
    navLinks.push(
      el('a', {
        href: '#/admin',
        className: `nav-link${isAdminEventRoute ? ' active' : ''}`,
        textContent: 'Eventi',
      }),
      el('a', {
        href: '#/admin/members',
        className: `nav-link${activeRoute === 'admin-members' ? ' active' : ''}`,
        textContent: 'Account',
      }),
    );
  } else if (isTeacher) {
    brandHref = '#/teacher';
    roleBadge = statusBadge('Docente', 'info');
    navLinks.push(
      el('a', {
        href: '#/teacher',
        className: `nav-link${isTeacherEventRoute ? ' active' : ''}`,
        textContent: 'Eventi',
      }),
    );
  } else {
    navLinks.push(
      el('a', {
        href: '#/dashboard',
        className: `nav-link${activeRoute === 'member-dashboard' ? ' active' : ''}`,
        textContent: 'Bacheca',
      }),
    );
  }

  const displayName = profile?.full_name || profile?.email || '';

  const header = el(
    'header',
    { className: 'app-header' },
    el(
      'div',
      { className: 'container app-header-inner' },
      el(
        'div',
        { className: 'row-wrap' },
        el('a', {
          href: brandHref,
          className: 'brand',
          textContent: CONFIG.APP_NAME,
        }),
        el('nav', { className: 'nav', ariaLabel: 'Navigazione principale' }, navLinks),
      ),
      el(
        'div',
        { className: 'user-controls' },
        el('span', {
          className: 'user-label',
          title: profile?.email || displayName,
          textContent: displayName,
        }),
        roleBadge,
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: 'Esci',
          onClick: onSignOut,
        }),
      ),
    ),
  );

  const main = el('main', { className: 'app-main container' });
  if (contentNode) {
    main.appendChild(contentNode);
  }

  return el('div', { className: 'app-shell' }, header, main);
}

const DEADLINE_META = {
  overdue: { label: 'Scaduto', variant: 'danger' },
  soon: { label: 'In scadenza', variant: 'warning' },
  upcoming: { label: 'In arrivo', variant: 'info' },
  none: { label: 'Nessuna scadenza', variant: 'neutral' },
};

export function renderDeadlineBadge(iso) {
  const state = deadlineState(iso);
  const meta = DEADLINE_META[state] || DEADLINE_META.none;
  return statusBadge(meta.label, meta.variant);
}

const UPLOAD_STATUS_META = {
  uploaded: { label: 'Caricato', variant: 'info' },
  approved: { label: 'Approvato', variant: 'success' },
  rejected: { label: 'Rifiutato', variant: 'danger' },
  paper_delivered: { label: 'Consegnato in forma cartacea', variant: 'success' },
};

export function renderUploadStatusBadge(upload, isRequired = true) {
  if (!upload) {
    return statusBadge('Mancante', isRequired ? 'warning' : 'neutral');
  }
  const meta = UPLOAD_STATUS_META[upload.status] || { label: 'Caricato', variant: 'info' };
  return statusBadge(meta.label, meta.variant);
}

export function renderParticipationResponseBadge(response) {
  if (response === 'attending') {
    return statusBadge('Partecipa', 'success');
  }
  if (response === 'not_attending') {
    return statusBadge('Non partecipa', 'danger');
  }
  return statusBadge('In attesa di risposta', 'warning');
}

export function renderParticipationBadge(participation) {
  if (participation?.confirmed) {
    return statusBadge('Confermato', 'success');
  }
  if (participation?.declined || participation?.status === 'non_partecipa') {
    return statusBadge('Non partecipa', 'neutral');
  }
  return statusBadge('Non confermato', 'warning');
}

export function openExternalUrlWithFallback(rawUrl, fallbackSlot, linkLabel = 'Apri file') {
  const safeUrl = sanitizeHref(rawUrl);
  if (!safeUrl) {
    throw new Error('URL del file non valido o bloccato.');
  }

  if (fallbackSlot) {
    clearElement(fallbackSlot);
    fallbackSlot.classList.add('hidden');
  }

  const popup = window.open(safeUrl, '_blank', 'noopener,noreferrer');
  if (popup) {
    return true;
  }

  if (fallbackSlot) {
    const ttl = Number(CONFIG.SIGNED_URL_TTL_SECONDS) || 90;
    fallbackSlot.appendChild(
      el(
        'div',
        { className: 'popup-fallback-row' },
        el('span', {
          className: 'small muted',
          textContent: `Popup bloccato — apri il link direttamente (valido per ${ttl}s):`,
        }),
        el('a', {
          href: safeUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'btn btn-secondary btn-sm',
          textContent: linkLabel,
        }),
      ),
    );
    fallbackSlot.classList.remove('hidden');
  }

  showToast('Popup bloccato — usa il link mostrato sotto per aprire il file.', 'warning');
  return false;
}
