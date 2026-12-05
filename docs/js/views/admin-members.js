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

export function renderAdminMembersView({ profile } = {}) {
  const root = el('div', { className: 'stack-lg' });

  let members = [];
  let activeTab = 'active';
  let loading = true;
  let hasLoaded = false;
  let loadFailed = false;

  const statusSlot = el('div', { className: 'stack-sm' });
  const listSlot = el('div', { className: 'stack' });
  const tabsSlot = el('div');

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
    const errorBanner = el('div', { className: 'banner banner-danger hidden', role: 'alert' });
    const saveBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary',
      textContent: 'Save Changes',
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

          if (!fullName) {
            showErr('Full name is required.');
            nameInput.focus();
            return;
          }
          if (!validateEmail(email)) {
            showErr('Please enter a valid email address.');
            emailInput.focus();
            return;
          }

          saveBtn.disabled = true;
          saveBtn.textContent = 'Saving...';

          try {
            await callAdminMembers('update_member', {
              user_id: member.id,
              full_name: fullName,
              email,
            });
            closeModal();
            showToast('Member details updated.', 'success');
            await loadMembers();
          } catch (err) {
            if (isBackendUnavailableError(err)) {
              closeModal();
              setStatus(renderPausedBanner(loadMembers));
            } else {
              showErr(err?.message || 'Could not update member.');
            }
          } finally {
            if (saveBtn.isConnected) {
              saveBtn.disabled = false;
              saveBtn.textContent = 'Save Changes';
            }
          }
        },
      },
      errorBanner,
      el(
        'div',
        { className: 'field' },
        el('label', { className: 'field-label', for: 'edit-member-name', textContent: 'Full name' }),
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
      title: 'Edit Member',
      body: form,
    });
  };

  const openResetPasswordConfirm = (member) => {
    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn-primary',
      textContent: 'Reset Password',
      onClick: async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Resetting...';
        try {
          const result = await callAdminMembers('reset_password', {
            user_id: member.id,
          });
          closeModal();
          const creds = extractCredentialPayload(result, member.email);
          showCredentialModal({
            title: 'Password Reset',
            email: creds.email,
            password: creds.password,
            subtitle: `A new temporary password has been generated for ${member.full_name || member.email}. All previous sessions have been revoked.`,
          });
        } catch (err) {
          closeModal();
          handleActionError(err, 'Could not reset member password.');
        }
      },
    });

    openModal({
      title: 'Reset Member Password',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Generate a new password for ${member.full_name || member.email} (${member.email})?`,
        }),
        el('p', {
          className: 'muted small',
          textContent:
            'This will immediately revoke any active sessions for this member and invalidate their current password.',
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

  const openDeactivateConfirm = (member) => {
    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: 'Deactivate',
      onClick: async () => {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Deactivating...';
        try {
          await callAdminMembers('set_member_active', {
            user_id: member.id,
            is_active: false,
          });
          closeModal();
          showToast(`${member.full_name || member.email} deactivated.`, 'success');
          await loadMembers();
        } catch (err) {
          closeModal();
          handleActionError(err, 'Could not deactivate member.');
        }
      },
    });

    openModal({
      title: 'Deactivate Member',
      body: el(
        'div',
        { className: 'stack-sm' },
        el('p', {
          textContent: `Deactivate ${member.full_name || member.email} (${member.email})?`,
        }),
        el('p', {
          className: 'muted small',
          textContent:
            'They will be signed out immediately and moved to Archived. Existing event uploads and payment records remain intact.',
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

  const handleReactivate = async (member, button) => {
    button.disabled = true;
    button.textContent = 'Reactivating...';
    try {
      await callAdminMembers('set_member_active', {
        user_id: member.id,
        is_active: true,
      });
      showToast(`${member.full_name || member.email} reactivated.`, 'success');
      await loadMembers();
    } catch (err) {
      button.disabled = false;
      button.textContent = 'Reactivate';
      handleActionError(err, 'Could not reactivate member.');
    }
  };

  const renderDirectory = () => {
    const activeMembers = members.filter((m) => m.is_active !== false);
    const archivedMembers = members.filter((m) => m.is_active === false);
    const visible = activeTab === 'active' ? activeMembers : archivedMembers;

    clearElement(tabsSlot);
    tabsSlot.appendChild(
      el(
        'div',
        { className: 'tabs', role: 'tablist', ariaLabel: 'Member status filter' },
        el('button', {
          type: 'button',
          role: 'tab',
          ariaSelected: activeTab === 'active' ? 'true' : 'false',
          className: `tab${activeTab === 'active' ? ' active' : ''}`,
          textContent: `Active (${activeMembers.length})`,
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
          textContent: `Archived (${archivedMembers.length})`,
          onClick: () => {
            activeTab = 'archived';
            renderDirectory();
          },
        }),
      ),
    );

    clearElement(listSlot);

    if (loading) {
      listSlot.appendChild(
        el('div', { className: 'empty-state', textContent: 'Loading members...' }),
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
              ? 'No active members found.'
              : 'No archived members.',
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
        isAdminRole ? statusBadge('Admin', 'info') : statusBadge('Member', 'neutral'),
        isActive ? statusBadge('Active', 'success') : statusBadge('Archived', 'neutral'),
        isSelf ? statusBadge('You', 'warning') : null,
      ];

      const actionContent = [];
      if (isAdminRole || isSelf) {
        actionContent.push(
          el('span', { className: 'muted small', textContent: 'Managed via Supabase' }),
        );
      } else {
        actionContent.push(
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Edit',
            onClick: () => openEditModal(member),
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Reset Password',
            onClick: () => openResetPasswordConfirm(member),
          }),
        );

        if (isActive) {
          actionContent.push(
            el('button', {
              type: 'button',
              className: 'btn btn-danger btn-sm',
              textContent: 'Deactivate',
              onClick: () => openDeactivateConfirm(member),
            }),
          );
        } else {
          const reactivateBtn = el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            textContent: 'Reactivate',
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
                textContent: member.full_name || member.email || 'Unnamed member',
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
        setStatus(renderErrorBanner(err?.message || 'Unable to load members.', loadMembers));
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
    placeholder: 'Alex Rossi',
    required: true,
  });
  const createEmailInput = el('input', {
    id: 'create-member-email',
    name: 'email',
    type: 'email',
    className: 'input',
    placeholder: 'alex@example.com',
    required: true,
  });
  const createErrorSlot = el('div', { className: 'banner banner-danger hidden', role: 'alert' });
  const createSubmitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary',
    textContent: 'Create Member',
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

        if (!fullName) {
          showCreateError('Full name is required.');
          createNameInput.focus();
          return;
        }
        if (!validateEmail(email)) {
          showCreateError('Please enter a valid email address.');
          createEmailInput.focus();
          return;
        }

        createSubmitBtn.disabled = true;
        createSubmitBtn.textContent = 'Creating...';

        try {
          const result = await callAdminMembers('create_member', {
            full_name: fullName,
            email,
          });
          createForm.reset();
          const creds = extractCredentialPayload(result, email);
          showCredentialModal({
            title: 'Member Created',
            email: creds.email,
            password: creds.password,
            subtitle: `Share these credentials with ${fullName}. Members cannot change or reset their own password.`,
          });
          await loadMembers();
        } catch (err) {
          if (isBackendUnavailableError(err)) {
            setStatus(renderPausedBanner(loadMembers));
          } else {
            showCreateError(err?.message || 'Could not create member.');
          }
        } finally {
          if (createSubmitBtn.isConnected) {
            createSubmitBtn.disabled = false;
            createSubmitBtn.textContent = 'Create Member';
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
          textContent: 'Full name',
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
    el('div', { className: 'row-between' }, el('span', {
      className: 'muted small',
      textContent: 'A strong random password will be generated once for you to share.',
    }), createSubmitBtn),
  );

  const createCard = el(
    'section',
    { className: 'card stack' },
    el(
      'div',
      { className: 'stack-sm' },
      el('h2', { className: 'card-title', textContent: 'Create Member' }),
      el('p', {
        className: 'card-subtitle',
        textContent: 'Provision a new member account with a generated one-time password.',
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
      el('h2', { className: 'card-title', textContent: 'Member Directory' }),
      tabsSlot,
    ),
    listSlot,
  );

  root.append(
    el(
      'div',
      { className: 'page-header' },
      el(
        'div',
        null,
        el('h1', { className: 'page-title', textContent: 'Members' }),
        el('p', {
          className: 'muted small',
          textContent:
            'Manage group accounts, reset forgotten passwords, and archive inactive members.',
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
