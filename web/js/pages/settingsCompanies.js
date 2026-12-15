// Empresa activa, mis empresas, miembros e invitaciones (S2).
import { api, ApiError } from '../api.js';
import { h, clear } from '../dom.js';
import { field, select, textInput, applyErrors } from '../forms.js';
import { TENANT_ROLE_LABELS, canTenant, session } from '../session.js';
import { emptyState, errorState, loadingState, toast } from '../ui.js';

const roleOptions = Object.entries(TENANT_ROLE_LABELS).map(([value, label]) => ({ value, label }));

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);

  async function load() {
    try {
      const [mine, members, invitations] = await Promise.all([
        api.tenants(),
        canTenant('admin') ? api.members().catch(() => null) : Promise.resolve(null),
        canTenant('admin') ? api.invitations().catch(() => []) : Promise.resolve([]),
      ]);
      draw(mine, members, invitations);
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  function draw(mine, members, invitations) {
    const parts = [];

    // Empresa activa y cambio entre empresas propias.
    parts.push(h('div', { class: 'card-pad stack' },
      h('h3', null, 'Empresa activa'),
      h('p', null, h('strong', null, mine.tenant?.name ?? session.tenant?.name ?? ''),
        ' · Tu rol: ', TENANT_ROLE_LABELS[mine.tenantRole] ?? mine.tenantRole ?? ''),
      mine.memberships.length > 1
        ? h('div', { class: 'toolbar' },
            h('span', { class: 'muted' }, 'Cambiar de empresa:'),
            ...mine.memberships.map((m) => h('button', {
              class: `btn btn-sm${m.tenant.id === mine.tenant?.id ? ' btn-primary' : ''}`, type: 'button',
              disabled: m.tenant.id === mine.tenant?.id ? true : null,
              onClick: async () => {
                try { await api.switchTenant(m.tenant.id); location.hash = '#/'; location.reload(); }
                catch (e) { toast(e.message, 'error'); }
              },
            }, m.tenant.name)))
        : h('p', { class: 'muted' }, 'Solo perteneces a esta empresa.'),
    ));

    // Crear otra empresa (quedas como propietario de la nueva).
    const createF = {
      name: field({ label: 'Nombre de la nueva empresa', control: textInput('', { maxlength: '120' }) }),
      legalName: field({ label: 'Razón social (opcional)', control: textInput('', { maxlength: '160' }) }),
    };
    const createForm = h('form', { class: 'stack', novalidate: true },
      h('h3', null, 'Crear otra empresa'),
      h('p', { class: 'muted' }, 'Cada empresa tiene sus propios ingredientes, recetas, compras, finanzas y equipo. Nada se mezcla entre empresas.'),
      ...Object.values(createF).map((x) => x.el),
      h('div', null, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Crear empresa')));
    createForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const created = await api.createTenant({ name: createF.name.control.value, legalName: createF.legalName.control.value });
        await api.switchTenant(created.tenant.id);
        toast('Empresa creada');
        location.hash = '#/';
        location.reload();
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (!applyErrors(createF, err.fields)) toast(err.message, 'error');
      }
    });
    parts.push(h('div', { class: 'card-pad' }, createForm));

    // Miembros de la empresa activa.
    if (members) {
      parts.push(h('div', { class: 'stack' },
        h('h3', null, 'Miembros de esta empresa'),
        members.length === 0
          ? emptyState({ title: 'Sin miembros', text: 'Invita a tu equipo.' })
          : h('div', { class: 'table-wrap' }, h('table', null,
              h('thead', null, h('tr', null, ['Nombre', 'Correo', 'Rol', 'Estado', ''].map((x) => h('th', null, x)))),
              h('tbody', null, members.map((m) => h('tr', null,
                h('td', null, h('strong', null, m.name), m.userId === session.user?.id ? h('span', { class: 'sub' }, 'Tú') : null),
                h('td', null, m.email),
                h('td', null, h('select', {
                  class: 'input', 'aria-label': `Rol de ${m.name}`,
                  onChange: async (e) => {
                    try { await api.changeMemberRole(m.userId, e.target.value); toast('Rol actualizado'); load(); }
                    catch (err) { toast(err.message, 'error'); load(); }
                  },
                }, roleOptions.map((o) => h('option', { value: o.value, selected: o.value === m.role ? true : null }, o.label)))),
                h('td', null, h('span', { class: `badge ${m.active ? 'good' : 'out'}` }, m.active ? 'Activo' : 'Desactivado')),
                h('td', null, m.userId === session.user?.id ? null : h('button', {
                  class: 'btn btn-sm btn-ghost', type: 'button',
                  onClick: async () => {
                    try { await api.removeMember(m.userId); toast('Miembro retirado'); load(); }
                    catch (err) { toast(err.message, 'error'); }
                  },
                }, 'Retirar')))))))));

      // Invitar por correo: el código se muestra una sola vez para pasarlo a la persona.
      const inviteF = {
        email: field({ label: 'Correo de la persona', control: textInput('', { type: 'email', maxlength: '160' }) }),
        role: field({ label: 'Rol', control: select(roleOptions, 'employee') }),
      };
      const inviteMsg = h('div', { class: 'notice', hidden: true });
      const inviteForm = h('form', { class: 'stack', novalidate: true },
        h('h3', null, 'Invitar a esta empresa'),
        h('p', { class: 'muted' }, 'La persona debe tener cuenta en Brandium con ese mismo correo y pegar el código en «Aceptar una invitación». El código caduca en 7 días y solo se muestra una vez.'),
        ...Object.values(inviteF).map((x) => x.el),
        inviteMsg,
        h('div', null, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Crear invitación')));
      inviteForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const res = await api.invite({ email: inviteF.email.control.value, role: inviteF.role.control.value });
          inviteMsg.hidden = false;
          inviteMsg.textContent = `Código de invitación para ${res.invitation.email}: ${res.token}`;
          toast('Invitación creada');
        } catch (err) {
          if (!(err instanceof ApiError)) throw err;
          if (!applyErrors(inviteF, err.fields)) toast(err.message, 'error');
        }
      });
      parts.push(h('div', { class: 'card-pad' }, inviteForm));

      const pending = invitations.filter((i) => i.status === 'pending');
      if (pending.length) {
        parts.push(h('div', { class: 'card-pad stack' },
          h('h3', null, 'Invitaciones pendientes'),
          ...pending.map((i) => h('div', { class: 'toolbar' },
            h('span', null, `${i.email} · ${TENANT_ROLE_LABELS[i.role] ?? i.role}`),
            h('button', {
              class: 'btn btn-sm btn-ghost', type: 'button',
              onClick: async () => {
                try { await api.revokeInvitation(i.id); toast('Invitación revocada'); load(); }
                catch (err) { toast(err.message, 'error'); }
              },
            }, 'Revocar')))));
      }
    }

    // Aceptar una invitación recibida.
    const acceptF = { token: field({ label: 'Código de invitación', control: textInput('', { maxlength: '200' }) }) };
    const acceptForm = h('form', { class: 'stack', novalidate: true },
      h('h3', null, 'Aceptar una invitación'),
      h('p', { class: 'muted' }, 'Pega el código que te han pasado. La invitación debe ser para tu correo.'),
      acceptF.token.el,
      h('div', null, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Aceptar invitación')));
    acceptForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const view = await api.acceptInvitation(acceptF.token.control.value);
        await api.switchTenant(view.tenant.id);
        toast(`Ya formas parte de ${view.tenant.name}`);
        location.hash = '#/';
        location.reload();
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        toast(err.message, 'error');
      }
    });
    parts.push(h('div', { class: 'card-pad' }, acceptForm));

    clear(root).append(...parts);
  }

  load();
}
