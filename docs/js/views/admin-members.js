import { callAdminMembers, listMembers } from '../api.js';
import {
  closeModal,
  openModal,
  renderErrorBanner,
  renderPausedBanner,
  showCredentialModal,
  showToast,
  statusBadge,
} from '../ui.js';
import {
  clearElement,
  el,
  isBackendUnavailableError,
  normalizeEmail,
  validateEmail,
} from '../utils.js';

function extractCredentialPayload(result, fallbackEmail = '') {
  const password =
    result?.password ?? result?.temporary_password ?? result?.temp_password ?? '';
  const email =
    result?.email ?? result?.user?.email ?? result?.member?.email ?? fallbackEmail;
  return { email, password };
}

const ROLE_META = {
  admin: { label: 'Admin', variant: 'info' },
  teacher: { label: 'Docente', variant: 'warning' },
  member: { label: 'Studente', variant: 'neutral' },
};

function getRoleHint(role) {
  if (role === 'teacher') {
    return 'Accesso in sola lettura agli eventi: può vedere l’elenco completo degli studenti con stato di partecipazione, consegna documenti e pagamenti.';
  }
  return 'Può vedere gli eventi assegnati, confermare o rifiutare la partecipazione, caricare documenti e segnalare pagamenti.';
}

function getRoleBadge(role) {
  const meta = ROLE_META[role] || ROLE_META.member;
  return statusBadge(meta.label, meta.variant);
}

export function renderAdminMembersView({ profile } = {}) {
  const root = el('div', { className: 'stack-lg' });

  let members = [];
  let activeTab = 'active';
  let roleFilter = 'all';
  let loading = true;
  let hasLoaded = false;
  let loadFailed = false;

  const statusSlot = el('div', { className: 'stack-sm' });
  const listSlot = el('div', { className: 'stack' });
  const tabsSlot = el('div');
  const roleFilterSlot = el('div');

  const setStatus = (node) => {
    clearElement(statusSlot);
    if (node) statusSlot.appendChild(node);
  };

  const handleActionError = (err, fallbackMessage) => {
    if (isBackendUnavailableError(err)) {
      setStatus(renderPausedBanner(loadMembers));
    } else {
      showToast(err?.message || fallbackMessage, 'danger');
    }
  };

  const openEditModal = (member) => {
    const nameInput = el('input', {
      id: 'edit-member-name',
      type: 'text',
      className: 'input',
      value: member.full_name || '',
      required: true,
    });
    const emailInput = el('input', {
      id: 'edit-member-email',
      type: 'email',
      className: 'input',
      value: member.email || '',
      required: true,
    });
    const roleSelect = el(
      'select',
      { id: 'edit-member-role', className: 'select' },
      el('option', {
        value: 'member',
        textContent: 'Studente',
        selected: (member.role || 'member') === 'member',
      }),
      el('option', {
        value: 'teacher',
        textContent: 'Docente (sola lettura eventi)',
        selected: member.role === 'teacher',
      }),
    );
    const roleHint = el('span', {
      className: 'field-hint',
      textContent: getRoleHint(roleSelect.value),
    });
    roleSelect.addEventListener('change', () => {
      roleHint.textContent = getRoleHint(roleSelect.value);
    });
    const errorBanner = el('div', { className: 'banner banner-danger hidden', role: 'alert' });
    const saveBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary',
      textContent: 'Salva modifiche',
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
        onSubmit: async (event) => {
          event.preventDefault();
          errorBanner.classList.add('hidden');

          const fullName = nameInput.value.trim();
          const email = normalizeEmail(emailInput.value);
          const role = roleSelect.value === 'teacher' ? 'teacher' : 'member';

          if (!fullName) {
            showErr('Il nome completo è obbligatorio.');
            nameInput.focus();
            return;
          }
          if (!validateEmail(email)) {
            showErr('Inserisci un indirizzo email valido.');
            emailInput.focus();
            return;
          }

          saveBtn.disabled = true;
          saveBtn.textContent = 'Salvataggio...';

          try {
            await callAdminMembers('update_member', {
              user_id: member.id,
              full_name: fullName,
              email,
              role,
            });
            closeModal();
            showToast('Account aggiornato.', 'success');
            await loadMembers();
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              closeModal();
              setStatus(renderPausedBanner(loadMembers));
            } else {
              showErr(err?.message || "Impossibile aggiornare l'account.");
            }
          } finally {
            if (saveBtn.isConnected) {
              saveBtn.disabled = false;
              saveBtn.textContent = 'Salva modifiche';
            }
          }
        },
      },
      errorBanner,
      el(
        'div',
        { className: 'field' },
        el('label', { className: 'field-label', for: 'edit-member-name', textContent: 'Nome completo' }),
        nameInput,
      ),
      el(
        'div',
        { className: 'field' },
        el('label', { className: 'field-label', for: 'edit-member-email', textContent: 'Email' }),
        emailInput,
      ),
      el(
        'div',
        { className: 'field' },
        el('label', { className: 'field-label', for: 'edit-member-role', textContent: 'Ruolo account' }),
        roleSelect,
        roleHint,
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
      title: 'Modifica account',
      body: form,
    });
  };

  const openResetPasswordConfirm = (member) => {
    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn-primary',
      textContent: 'Reimposta password',
      onClick: async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Reimpostazione...';
        try {
          const result = await callAdminMembers('reset_password', {
            user_id: member.id,
          });
          closeModal();
          const creds = extractCredentialPayload(result, member.email);
          showCredentialModal({
            title: 'Password reimpostata',
            email: creds.email,
            password: creds.password,
            subtitle: `È stata generata una nuova password per ${member.full_name || member.email}. Tutte le sessioni precedenti sono state revocate.`,
          });
        } catch (err) {
          closeModal();
          handleActionError(err, 'Impossibile reimpostare la password del membro.');
        }
      },
    });

    openModal({
      title: 'Reimposta password membro',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Generare una nuova password per ${member.full_name || member.email} (${member.email})?`,
        }),
        el('p', {
          className: 'muted small',
          textContent:
            'Tutte le sessioni attive di questo membro verranno revocate immediatamente e la password attuale non sarà più valida.',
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

  const openDeactivateConfirm = (member) => {
    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: 'Disattiva',
      onClick: async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Disattivazione...';
        try {
          await callAdminMembers('set_member_active', {
            user_id: member.id,
            is_active: false,
          });
          closeModal();
          showToast(`${member.full_name || member.email} disattivato.`, 'success');
          await loadMembers();
        } catch (err) {
          closeModal();
          handleActionError(err, 'Impossibile disattivare il membro.');
        }
      },
    });

    openModal({
      title: 'Disattiva membro',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Disattivare ${member.full_name || member.email} (${member.email})?`,
        }),
        el('p', {
          className: 'muted small',
          textContent:
            'Verrà disconnesso immediatamente e spostato tra gli archiviati. Documenti caricati e pagamenti esistenti resteranno conservati.',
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

  const handleReactivate = async (member, button) => {
    button.disabled = true;
    button.textContent = 'Riattivazione...';
    try {
      await callAdminMembers('set_member_active', {
        user_id: member.id,
        is_active: true,
      });
      showToast(`${member.full_name || member.email} riattivato.`, 'success');
      await loadMembers();
    } catch (err) {
      button.disabled = false;
      button.textContent = 'Riattiva';
      handleActionError(err, 'Impossibile riattivare il membro.');
    }
  };

  const renderDirectory = () => {
    const activeMembers = members.filter((m) => m.is_active !== false);
    const archivedMembers = members.filter((m) => m.is_active === false);
    const tabList = activeTab === 'active' ? activeMembers : archivedMembers;
    const studentsCount = tabList.filter((m) => (m.role || 'member') === 'member').length;
    const teachersCount = tabList.filter((m) => m.role === 'teacher').length;
    const visible = tabList.filter((m) => {
      if (roleFilter === 'member') return (m.role || 'member') === 'member';
      if (roleFilter === 'teacher') return m.role === 'teacher';
      return true;
    });

    clearElement(tabsSlot);
    tabsSlot.appendChild(
      el(
        'div',
        { className: 'tabs', role: 'tablist', ariaLabel: 'Filtro stato account' },
        el('button', {
          type: 'button',
          role: 'tab',
          ariaSelected: activeTab === 'active' ? 'true' : 'false',
          className: `tab${activeTab === 'active' ? ' active' : ''}`,
          textContent: `Attivi (${activeMembers.length})`,
          onClick: () => {
            activeTab = 'active';
            renderDirectory();
          },
        }),
        el('button', {
          type: 'button',
          role: 'tab',
          ariaSelected: activeTab === 'archived' ? 'true' : 'false',
          className: `tab${activeTab === 'archived' ? ' active' : ''}`,
          textContent: `Archiviati (${archivedMembers.length})`,
          onClick: () => {
            activeTab = 'archived';
            renderDirectory();
          },
        }),
      ),
    );

    clearElement(roleFilterSlot);
    roleFilterSlot.appendChild(
      el(
        'div',
        { className: 'filter-bar', role: 'group', ariaLabel: 'Filtra per ruolo' },
        [
          { id: 'all', label: `Tutti (${tabList.length})` },
          { id: 'member', label: `Studenti (${studentsCount})` },
          { id: 'teacher', label: `Docenti (${teachersCount})` },
        ].map((opt) =>
          el('button', {
            type: 'button',
            className: `filter-pill${roleFilter === opt.id ? ' active' : ''}`,
            ariaPressed: roleFilter === opt.id ? 'true' : 'false',
            textContent: opt.label,
            onClick: () => {
              roleFilter = opt.id;
              renderDirectory();
            },
          }),
        ),
      ),
    );

    clearElement(listSlot);

    if (loading) {
      listSlot.appendChild(
        el('div', { className: 'empty-state', textContent: 'Caricamento account...' }),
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
              ? 'Nessun account attivo trovato per questo filtro.'
              : 'Nessun account archiviato per questo filtro.',
        }),
      );
      return;
    }

    const listEl = el('div', { className: 'member-list' });

    for (const member of visible) {
      const isSelf = member.id === profile?.id;
      const isAdminRole = member.role === 'admin';
      const isActive = member.is_active !== false;

      const badges = [
        getRoleBadge(member.role || 'member'),
        isActive ? statusBadge('Attivo', 'success') : statusBadge('Archiviato', 'neutral'),
        isSelf ? statusBadge('Tu', 'warning') : null,
      ];

      const actionContent = [];
      if (isAdminRole || isSelf) {
        actionContent.push(
          el('span', { className: 'muted small', textContent: 'Gestito via Supabase' }),
        );
      } else {
        actionContent.push(
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Modifica',
            onClick: () => openEditModal(member),
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Reimposta password',
            onClick: () => openResetPasswordConfirm(member),
          }),
        );

        if (isActive) {
          actionContent.push(
            el('button', {
              type: 'button',
              className: 'btn btn-danger btn-sm',
              textContent: 'Disattiva',
              onClick: () => openDeactivateConfirm(member),
            }),
          );
        } else {
          const reactivateBtn = el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Riattiva',
            onClick: () => handleReactivate(member, reactivateBtn),
          });
          actionContent.push(reactivateBtn);
        }
      }

      listEl.appendChild(
        el(
          'div',
          { className: 'member-item' },
          el(
            'div',
            { className: 'member-info' },
            el(
              'div',
              { className: 'row-wrap' },
              el('span', {
                className: 'member-name',
                textContent: member.full_name || member.email || 'Membro senza nome',
              }),
              badges,
            ),
            el('span', { className: 'member-email', textContent: member.email || '' }),
          ),
          el('div', { className: 'member-actions' }, actionContent),
        ),
      );
    }

    listSlot.appendChild(listEl);
  };

  const loadMembers = async () => {
    loading = true;
    loadFailed = false;
    setStatus(null);
    renderDirectory();

    try {
      members = await listMembers();
      hasLoaded = true;
    } catch (err) {
      loadFailed = true;
      if (isBackendUnavailableError(err)) {
        setStatus(renderPausedBanner(loadMembers));
      } else {
        setStatus(renderErrorBanner(err?.message || 'Impossibile caricare i membri.', loadMembers));
      }
    } finally {
      loading = false;
      renderDirectory();
    }
  };

  // Create Member card
  const createNameInput = el('input', {
    id: 'create-member-name',
    name: 'full_name',
    type: 'text',
    className: 'input',
    placeholder: 'Mario Rossi',
    required: true,
  });
  const createEmailInput = el('input', {
    id: 'create-member-email',
    name: 'email',
    type: 'email',
    className: 'input',
    placeholder: 'mario@esempio.it',
    required: true,
  });
  const createRoleSelect = el(
    'select',
    { id: 'create-member-role', name: 'role', className: 'select' },
    el('option', { value: 'member', textContent: 'Studente', selected: true }),
    el('option', { value: 'teacher', textContent: 'Docente (sola lettura eventi)' }),
  );
  const createRoleHint = el('span', {
    className: 'field-hint',
    textContent: getRoleHint('member'),
  });
  const createErrorSlot = el('div', { className: 'banner banner-danger hidden', role: 'alert' });
  const createSubmitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary',
    textContent: 'Crea account',
  });

  createRoleSelect.addEventListener('change', () => {
    createRoleHint.textContent = getRoleHint(createRoleSelect.value);
  });

  const showCreateError = (msg) => {
    createErrorSlot.textContent = msg;
    createErrorSlot.classList.remove('hidden');
  };

  const createForm = el(
    'form',
    {
      className: 'form',
      noValidate: true,
      onSubmit: async (event) => {
        event.preventDefault();
        createErrorSlot.classList.add('hidden');

        const fullName = createNameInput.value.trim();
        const email = normalizeEmail(createEmailInput.value);
        const role = createRoleSelect.value === 'teacher' ? 'teacher' : 'member';
        const roleLabel = role === 'teacher' ? 'Docente' : 'Studente';

        if (!fullName) {
          showCreateError('Il nome completo è obbligatorio.');
          createNameInput.focus();
          return;
        }
        if (!validateEmail(email)) {
          showCreateError('Inserisci un indirizzo email valido.');
          createEmailInput.focus();
          return;
        }

        createSubmitBtn.disabled = true;
        createSubmitBtn.textContent = 'Creazione...';

        try {
          const result = await callAdminMembers('create_member', {
            full_name: fullName,
            email,
            role,
          });
          createForm.reset();
          createRoleHint.textContent = getRoleHint('member');
          const creds = extractCredentialPayload(result, email);
          showCredentialModal({
            title: `${roleLabel} creato`,
            email: creds.email,
            password: creds.password,
            subtitle: `Condividi queste credenziali (${roleLabel}) con ${fullName}. Gli utenti non possono modificare o reimpostare la propria password.`,
          });
          await loadMembers();
        } catch (err) {
          if (isBackendUnavailableError(err)) {
            setStatus(renderPausedBanner(loadMembers));
          } else {
            showCreateError(err?.message || "Impossibile creare l'account.");
          }
        } finally {
          if (createSubmitBtn.isConnected) {
            createSubmitBtn.disabled = false;
            createSubmitBtn.textContent = 'Crea account';
          }
        }
      },
    },
    createErrorSlot,
    el(
      'div',
      { className: 'grid grid-2' },
      el(
        'div',
        { className: 'field' },
        el('label', {
          className: 'field-label',
          for: 'create-member-name',
          textContent: 'Nome completo',
        }),
        createNameInput,
      ),
      el(
        'div',
        { className: 'field' },
        el('label', {
          className: 'field-label',
          for: 'create-member-email',
          textContent: 'Email',
        }),
        createEmailInput,
      ),
    ),
    el(
      'div',
      { className: 'field' },
      el('label', {
        className: 'field-label',
        for: 'create-member-role',
        textContent: 'Tipo di account',
      }),
      createRoleSelect,
      createRoleHint,
    ),
    el('div', { className: 'row-between' }, el('span', {
      className: 'muted small',
      textContent: 'Verrà generata una password sicura una tantum da consegnare al titolare dell’account.',
    }), createSubmitBtn),
  );

  const createCard = el(
    'section',
    { className: 'card stack' },
    el(
      'div',
      { className: 'stack-sm' },
      el('h2', { className: 'card-title', textContent: 'Crea account' }),
      el('p', {
        className: 'card-subtitle',
        textContent: 'Scegli se creare un account Studente oppure Docente (sola lettura degli eventi).',
      }),
    ),
    createForm,
  );

  const directoryCard = el(
    'section',
    { className: 'card stack' },
    el(
      'div',
      { className: 'row-between' },
      el('h2', { className: 'card-title', textContent: 'Elenco account' }),
      tabsSlot,
    ),
    roleFilterSlot,
    listSlot,
  );

  root.append(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title', textContent: 'Account' }),
        el('p', {
          className: 'muted small',
          textContent:
            'Gestisci gli account Studente e Docente, reimposta le password e archivia gli account inattivi.',
        }),
      ),
    ),
    statusSlot,
    createCard,
    directoryCard,
  );

  void loadMembers();
  return root;
}
