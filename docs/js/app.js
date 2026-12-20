import { CONFIG } from '../config.js';
import { getOwnProfile, getSession, signOut } from './api.js';
import { navigate, parseHash } from './router.js';
import { getSupabase } from './supabase.js';
import {
  closeModal,
  renderLayout,
  renderPausedBanner,
  renderSetupNotice,
  showToast,
} from './ui.js';
import { clearElement, el, isBackendUnavailableError, isConfigReady } from './utils.js';
import { renderAdminMembersView } from './views/admin-members.js';
import {
  renderAdminEventDetailView,
  renderAdminEventFormView,
  renderAdminEventsView,
} from './views/admin-events.js';
import { renderLoginView } from './views/login.js';
import { renderMemberDashboardView } from './views/member-dashboard.js';
import {
  renderTeacherEventDetailView,
  renderTeacherEventsView,
} from './views/teacher-events.js';

const appRoot = document.getElementById('app');

const state = {
  session: null,
  profile: null,
  loginError: '',
  backendUnavailable: false,
  initialized: false,
};

let authGeneration = 0;

async function handleSignOut() {
  closeModal();
  state.loginError = '';
  try {
    await signOut();
  } catch (err) {
    if (!isBackendUnavailableError(err)) {
      showToast(err?.message || 'Errore durante la disconnessione.', 'warning');
    }
  } finally {
    state.session = null;
    state.profile = null;
    navigate('#/login');
    renderCurrentRoute();
  }
}

function renderBlockedState() {
  clearElement(appRoot);
  appRoot.appendChild(
    el(
      'div',
      { className: 'auth-shell' },
      el(
        'div',
        { className: 'card auth-card stack' },
        el('h1', { className: 'page-title', textContent: CONFIG.APP_NAME }),
        renderPausedBanner(() => syncFromSession()),
        el(
          'div',
          { className: 'row' },
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Esci',
            onClick: handleSignOut,
          }),
        ),
      ),
    ),
  );
}

function renderCurrentRoute() {
  if (!appRoot) return;

  if (!isConfigReady(CONFIG)) {
    clearElement(appRoot);
    appRoot.appendChild(renderSetupNotice());
    return;
  }

  if (!state.initialized) {
    clearElement(appRoot);
    appRoot.appendChild(
      el(
        'div',
        { className: 'auth-shell' },
        el(
          'div',
          { className: 'card auth-card stack-sm', role: 'status' },
          el('h1', { className: 'page-title', textContent: CONFIG.APP_NAME }),
          el('p', { className: 'muted small no-margin', textContent: 'Verifica della sessione in corso...' }),
        ),
      ),
    );
    return;
  }

  if (state.backendUnavailable && !state.profile) {
    if (state.session) {
      renderBlockedState();
      return;
    }
  }

  const { route, params } = parseHash(window.location.hash);

  // Guard 1: Unauthenticated users must go to #/login
  if (!state.session || !state.profile) {
    if (route !== 'login') {
      navigate('#/login');
    }
    clearElement(appRoot);
    appRoot.appendChild(
      renderLoginView({
        errorMessage: state.loginError,
        backendUnavailable: state.backendUnavailable,
        onRetry: () => syncFromSession(),
        onSignedIn: async (data) => {
          state.loginError = '';
          if (data?.session) {
            await applySession(data.session);
          }
        },
      }),
    );
    return;
  }

  const role = state.profile.role || 'member';
  const roleHome =
    role === 'admin' ? '#/admin' : role === 'teacher' ? '#/teacher' : '#/dashboard';

  // Guard 2: Home or login when authenticated redirects to role home
  if (route === 'home' || route === 'login') {
    if (window.location.hash !== roleHome) {
      navigate(roleHome);
      return;
    }
  }

  // Guard 3: Strict per-role route isolation
  if (route.startsWith('admin') && role !== 'admin') {
    navigate(roleHome);
    return;
  }
  if (route.startsWith('teacher') && role !== 'teacher') {
    navigate(roleHome);
    return;
  }
  if (route === 'member-dashboard' && role !== 'member') {
    navigate(roleHome);
    return;
  }

  let viewNode = null;

  switch (route) {
    case 'admin-members':
      viewNode = renderAdminMembersView({ profile: state.profile });
      break;
    case 'admin-events':
      viewNode = renderAdminEventsView({ profile: state.profile });
      break;
    case 'admin-event-form':
      viewNode = renderAdminEventFormView({
        eventId: params.id || null,
        profile: state.profile,
      });
      break;
    case 'admin-event-detail':
      viewNode = renderAdminEventDetailView({
        eventId: params.id,
        profile: state.profile,
      });
      break;
    case 'teacher-events':
      viewNode = renderTeacherEventsView({ profile: state.profile });
      break;
    case 'teacher-event-detail':
      viewNode = renderTeacherEventDetailView({
        eventId: params.id,
        profile: state.profile,
      });
      break;
    case 'member-dashboard':
    default:
      viewNode = renderMemberDashboardView({ profile: state.profile });
      break;
  }

  clearElement(appRoot);
  appRoot.appendChild(
    renderLayout(
      {
        profile: state.profile,
        activeRoute: route,
        onSignOut: handleSignOut,
      },
      viewNode,
    ),
  );
}

async function applySession(nextSession, { force = false } = {}) {
  if (
    !force &&
    state.initialized &&
    !state.backendUnavailable &&
    nextSession?.user?.id &&
    state.session?.user?.id === nextSession.user.id &&
    state.session?.access_token === nextSession.access_token &&
    state.profile
  ) {
    return;
  }

  const gen = ++authGeneration;

  if (!nextSession?.user?.id) {
    state.session = null;
    state.profile = null;
    state.backendUnavailable = false;
    state.initialized = true;
    renderCurrentRoute();
    return;
  }

  try {
    const profile = await getOwnProfile(nextSession.user.id);
    if (gen !== authGeneration) return;

    if (!profile || profile.is_active === false) {
      state.loginError =
        "Questo account è stato disattivato. Contatta l'amministratore del gruppo.";
      state.session = null;
      state.profile = null;
      state.backendUnavailable = false;
      state.initialized = true;
      try {
        await signOut();
      } catch {
        // Ignore signOut failures while forcing inactive user out
      }
      navigate('#/login');
      renderCurrentRoute();
      return;
    }

    state.session = nextSession;
    state.profile = profile;
    state.loginError = '';
    state.backendUnavailable = false;
    state.initialized = true;
    renderCurrentRoute();
  } catch (err) {
    if (gen !== authGeneration) return;

    if (isBackendUnavailableError(err)) {
      state.session = nextSession;
      state.profile = null;
      state.backendUnavailable = true;
      state.initialized = true;
      renderCurrentRoute();
      return;
    }

    state.session = null;
    state.profile = null;
    state.loginError = err?.message || 'Impossibile caricare il profilo utente.';
    state.initialized = true;
    renderCurrentRoute();
  }
}

async function syncFromSession() {
  try {
    const session = await getSession();
    await applySession(session, { force: true });
  } catch (err) {
    state.initialized = true;
    if (isBackendUnavailableError(err)) {
      state.backendUnavailable = true;
    } else {
      state.loginError = err?.message || 'Impossibile verificare la sessione.';
    }
    renderCurrentRoute();
  }
}

function boot() {
  if (!isConfigReady(CONFIG)) {
    renderCurrentRoute();
    return;
  }

  renderCurrentRoute();
  window.addEventListener('hashchange', renderCurrentRoute);

  const supabase = getSupabase();
  supabase.auth.onAuthStateChange((event, nextSession) => {
    // Defer async profile queries outside Supabase's auth lock callback
    setTimeout(() => {
      if (event === 'SIGNED_OUT') {
        closeModal();
        void applySession(null);
        return;
      }
      if (event === 'USER_UPDATED') {
        void applySession(nextSession, { force: true });
        return;
      }
      if (
        event === 'INITIAL_SESSION' ||
        event === 'SIGNED_IN' ||
        event === 'TOKEN_REFRESHED'
      ) {
        void applySession(nextSession);
      }
    }, 0);
  });

  void syncFromSession();
}

boot();
