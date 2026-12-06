import { CONFIG } from '../../config.js';
import { signIn } from '../api.js';
import { renderPausedBanner } from '../ui.js';
import {
  clearElement,
  el,
  isBackendUnavailableError,
  normalizeEmail,
  validateEmail,
} from '../utils.js';

function mapAuthError(err) {
  const raw = String(err?.message || err?.error_description || '');
  if (/banned|disabled|deactivated/i.test(raw)) {
    return "Questo account è stato disattivato. Contatta l'amministratore del gruppo.";
  }
  if (/invalid login credentials/i.test(raw)) {
    return 'Email o password non validi.';
  }
  if (/rate limit|too many requests/i.test(raw)) {
    return 'Troppi tentativi di accesso. Attendi qualche minuto e riprova.';
  }
  return raw || 'Impossibile accedere. Riprova.';
}

export function renderLoginView({
  errorMessage = '',
  backendUnavailable = false,
  onRetry,
  onSignedIn,
} = {}) {
  const alertSlot = el('div', { className: 'stack-sm' });

  const renderAlert = (node) => {
    clearElement(alertSlot);
    if (node) alertSlot.appendChild(node);
  };

  if (backendUnavailable) {
    renderAlert(renderPausedBanner(onRetry));
  } else if (errorMessage) {
    renderAlert(
      el(
        'div',
        { className: 'banner banner-danger', role: 'alert' },
        el('span', { textContent: errorMessage }),
      ),
    );
  }

  const emailInput = el('input', {
    id: 'login-email',
    name: 'email',
    type: 'email',
    className: 'input',
    autocomplete: 'username',
    placeholder: 'membro@esempio.it',
    required: true,
  });

  const passwordInput = el('input', {
    id: 'login-password',
    name: 'password',
    type: 'password',
    className: 'input',
    autocomplete: 'current-password',
    required: true,
  });

  const submitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary w-full',
    textContent: 'Accedi',
  });

  const attemptSignIn = async () => {
    renderAlert(null);

    const email = normalizeEmail(emailInput.value);
    const password = passwordInput.value;

    if (!validateEmail(email)) {
      renderAlert(
        el(
          'div',
          { className: 'banner banner-danger', role: 'alert' },
          el('span', { textContent: 'Inserisci un indirizzo email valido.' }),
        ),
      );
      emailInput.focus();
      return;
    }

    if (!password) {
      renderAlert(
        el(
          'div',
          { className: 'banner banner-danger', role: 'alert' },
          el('span', { textContent: 'Inserisci la tua password.' }),
        ),
      );
      passwordInput.focus();
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Accesso in corso...';

    try {
      const data = await signIn(email, password);
      if (typeof onSignedIn === 'function') {
        await onSignedIn(data);
      }
    } catch (err) {
      if (isBackendUnavailableError(err)) {
        renderAlert(
          renderPausedBanner(async () => {
            if (normalizeEmail(emailInput.value) && passwordInput.value) {
              await attemptSignIn();
            } else if (typeof onRetry === 'function') {
              await onRetry();
            }
          }),
        );
      } else {
        renderAlert(
          el(
            'div',
            { className: 'banner banner-danger', role: 'alert' },
            el('span', { textContent: mapAuthError(err) }),
          ),
        );
      }
    } finally {
      if (submitBtn.isConnected) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Accedi';
      }
    }
  };

  const form = el(
    'form',
    {
      className: 'form',
      noValidate: true,
      onSubmit: async (event) => {
        event.preventDefault();
        await attemptSignIn();
      },
    },
    el(
      'div',
      { className: 'field' },
      el('label', { className: 'field-label', for: 'login-email', textContent: 'Email' }),
      emailInput,
    ),
    el(
      'div',
      { className: 'field' },
      el('label', { className: 'field-label', for: 'login-password', textContent: 'Password' }),
      passwordInput,
    ),
    submitBtn,
  );

  return el(
    'div',
    { className: 'auth-shell' },
    el(
      'div',
      { className: 'card auth-card stack' },
      el(
        'div',
        { className: 'stack-sm' },
        el('h1', { className: 'page-title', textContent: CONFIG.APP_NAME }),
        el('p', {
          className: 'muted small',
          textContent: "Accedi con le credenziali fornite dall'amministratore del gruppo.",
        }),
      ),
      alertSlot,
      form,
    ),
  );
}
