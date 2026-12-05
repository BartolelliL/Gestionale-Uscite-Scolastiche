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
    return 'This account has been deactivated. Contact your group administrator.';
  }
  if (/invalid login credentials/i.test(raw)) {
    return 'Invalid email or password.';
  }
  return raw || 'Unable to sign in. Please try again.';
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
    placeholder: 'member@example.com',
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
    textContent: 'Sign in',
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
          el('span', { textContent: 'Please enter a valid email address.' }),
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
          el('span', { textContent: 'Please enter your password.' }),
        ),
      );
      passwordInput.focus();
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in...';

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
        submitBtn.textContent = 'Sign in';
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
          textContent: 'Sign in with the credentials provided by your group administrator.',
        }),
      ),
      alertSlot,
      form,
    ),
  );
}
