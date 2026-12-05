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
    ariaLabel: 'Dismiss notification',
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
    throw new Error('Clipboard access unavailable.');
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
        button.textContent = 'Copied!';
        showToast('Copied to clipboard.', 'success');
        if (resetTimer !== null) clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          button.textContent = label;
          resetTimer = null;
        }, 1800);
      } catch {
        showToast('Unable to copy automatically. Please copy the text manually.', 'warning');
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
    ariaLabel: 'Close dialog',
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
          'One-time notice: This generated password is shown only once and cannot be retrieved again after you close this dialog.',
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
      createCopyButton('Copy Password', safePassword),
      createCopyButton(
        'Copy Email & Password',
        `Email: ${safeEmail}\nPassword: ${safePassword}`,
      ),
    ),
  );

  openModal({
    title: title || 'Member Credentials',
    body: parts,
    actions: [
      {
        label: 'Done',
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
      textContent: 'Retry',
      onClick: async () => {
        if (retryBtn.disabled) return;
        retryBtn.disabled = true;
        retryBtn.textContent = 'Retrying...';
        try {
          await onRetry();
        } finally {
          if (retryBtn.isConnected) {
            retryBtn.disabled = false;
            retryBtn.textContent = 'Retry';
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
    'Service temporarily unavailable — your free-tier backend may be paused after 7 days of inactivity. Ask your admin to restore it in the Supabase dashboard, then retry.',
    'warning',
    onRetry,
  );
}

export function renderErrorBanner(message, onRetry) {
  return renderActionBanner(message || 'Something went wrong.', 'danger', onRetry);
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
            'Frontend setup required: configure SUPABASE_URL and SUPABASE_PUBLIC_KEY in docs/config.js.',
        }),
      ),
      el('p', {
        className: 'muted small no-margin',
        textContent:
          'Use only your public Publishable/anon key in docs/config.js (see Step 4 in MANUAL.md). Never store any Secret or service_role key in the repository.',
      }),
    ),
  );
}

export function renderLayout({ profile, activeRoute, onSignOut }, contentNode) {
  const isAdmin = profile?.role === 'admin';
  const isEventRoute =
    activeRoute === 'admin-events' ||
    activeRoute === 'admin-event-form' ||
    activeRoute === 'admin-event-detail';

  const navLinks = [];
  if (isAdmin) {
    navLinks.push(
      el('a', {
        href: '#/admin',
        className: `nav-link${isEventRoute ? ' active' : ''}`,
        textContent: 'Events',
      }),
      el('a', {
        href: '#/admin/members',
        className: `nav-link${activeRoute === 'admin-members' ? ' active' : ''}`,
        textContent: 'Members',
      }),
    );
  } else {
    navLinks.push(
      el('a', {
        href: '#/dashboard',
        className: `nav-link${activeRoute === 'member-dashboard' ? ' active' : ''}`,
        textContent: 'Dashboard',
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
          href: isAdmin ? '#/admin' : '#/dashboard',
          className: 'brand',
          textContent: CONFIG.APP_NAME,
        }),
        el('nav', { className: 'nav', ariaLabel: 'Primary navigation' }, navLinks),
      ),
      el(
        'div',
        { className: 'user-controls' },
        el('span', {
          className: 'user-label',
          title: profile?.email || displayName,
          textContent: displayName,
        }),
        isAdmin ? statusBadge('Admin', 'info') : null,
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          textContent: 'Sign out',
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
  overdue: { label: 'Overdue', variant: 'danger' },
  soon: { label: 'Due soon', variant: 'warning' },
  upcoming: { label: 'Upcoming', variant: 'info' },
  none: { label: 'No deadline', variant: 'neutral' },
};

export function renderDeadlineBadge(iso) {
  const state = deadlineState(iso);
  const meta = DEADLINE_META[state] || DEADLINE_META.none;
  return statusBadge(meta.label, meta.variant);
}

const UPLOAD_STATUS_META = {
  uploaded: { label: 'Uploaded', variant: 'info' },
  approved: { label: 'Approved', variant: 'success' },
  rejected: { label: 'Rejected', variant: 'danger' },
};

export function renderUploadStatusBadge(upload, isRequired = true) {
  if (!upload) {
    return statusBadge('Missing', isRequired ? 'warning' : 'neutral');
  }
  const meta = UPLOAD_STATUS_META[upload.status] || { label: 'Uploaded', variant: 'info' };
  return statusBadge(meta.label, meta.variant);
}

export function openExternalUrlWithFallback(rawUrl, fallbackSlot, linkLabel = 'Open file link') {
  const safeUrl = sanitizeHref(rawUrl);
  if (!safeUrl) {
    throw new Error('Blocked unsafe file URL.');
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
          textContent: `Popup blocked — open link directly (valid for ${ttl}s):`,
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

  showToast('Popup blocked — use the link shown below to open the file.', 'warning');
  return false;
}
