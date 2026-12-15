// Usuarios y permisos de la empresa activa (propietario y administrador).
import { api, ApiError } from '../api.js';
import { h, clear, icon, dateTime } from '../dom.js';
import { applyErrors, field, select, textInput } from '../forms.js';
import { TENANT_ROLE_LABELS, session } from '../session.js';
import { emptyState, errorState, loadingState, openDialog, toast } from '../ui.js';

const ROLE_HELP = [
  ['Propietario', 'Todo en esta empresa: miembros, ajustes, copias de seguridad, actividad y datos de demostración.'],
  ['Administrador', 'Datos del negocio, ajustes, miembros (gestores y empleados) y actividad. No copias ni otros administradores.'],
  ['Gestor', 'Crea, edita y borra datos de cocina, inventario, compras y finanzas. No administra miembros ni copias.'],
  ['Empleado', 'Solo lectura: consulta todo, usa Brandium AI y el comparador, y descarga informes. No cambia nada.'],
];
const roleOptions = Object.entries(TENANT_ROLE_LABELS).map(([value, label]) => ({ value, label }));
const pw = (autocomplete) => h('input', { class: 'input', type: 'password', autocomplete, maxlength: '200' });

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);

  async function load() {
    try {
      draw(await api.users());
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  function draw(users) {
    clear(root).append(
      h('div', { class: 'toolbar' }, h('div', { class: 'muted' }, `${users.filter((u) => u.active).length} usuarios activos`), h('button', { class: 'btn btn-primary', type: 'button', onClick: openCreate }, icon('plus', { size: 16, cls: '' }), 'Nuevo usuario')),
      users.length === 0
        ? emptyState({ title: 'Sin usuarios', text: 'Crea el primero.' })
        : h('div', { class: 'table-wrap' }, h('table', null,
            h('thead', null, h('tr', null, ['Nombre', 'Correo', 'Rol', 'Último acceso', 'Estado', ''].map((x) => h('th', null, x)))),
            h('tbody', null, users.map((u) => h('tr', null,
              h('td', null, h('strong', null, u.name), u.id === session.user?.id ? h('span', { class: 'sub' }, 'Tú') : null),
              h('td', null, u.email),
              h('td', null, h('span', { class: 'badge info' }, TENANT_ROLE_LABELS[u.tenantRole] ?? u.role)),
              h('td', { class: 'num' }, u.lastLoginAt ? dateTime(u.lastLoginAt) : h('span', { class: 'muted' }, 'Nunca')),
              h('td', null, h('span', { class: `badge ${u.active ? 'good' : 'out'}` }, u.active ? 'Activo' : 'Desactivado')),
              h('td', null, h('div', { class: 'row-actions' },
                h('button', { class: 'btn btn-sm btn-ghost', type: 'button', 'aria-label': `Editar a ${u.name}`, onClick: () => openEdit(u) }, icon('edit', { size: 16, cls: '' })),
                h('button', { class: 'btn btn-sm', type: 'button', onClick: () => openReset(u) }, 'Contraseña')))))))),
      h('div', { class: 'card-pad' }, h('h3', null, 'Qué puede hacer cada rol'), h('dl', { class: 'role-help' }, ROLE_HELP.flatMap(([t, d]) => [h('dt', null, t), h('dd', null, d)]))),
    );
  }

  function openCreate() {
    const f = {
      name: field({ label: 'Nombre', control: textInput('', { maxlength: '80' }) }),
      email: field({ label: 'Correo electrónico', control: textInput('', { type: 'email', maxlength: '160', autocomplete: 'off' }) }),
      role: field({ label: 'Rol', control: select(roleOptions, 'manager') }),
      password: field({ label: 'Contraseña inicial', hint: 'Mínimo 10 caracteres. Entrégasela por un canal seguro; puede cambiarla en “Mi cuenta”.', control: pw('new-password') }),
    };
    const form = h('form', { id: 'user-form', novalidate: true }, h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)));
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'user-form' }, 'Crear usuario');
    const { close } = openDialog({ title: 'Nuevo usuario', body: form, footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save] });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      save.disabled = true;
      try {
        await api.createUser(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.control.value])));
        close(); toast('Usuario creado'); load();
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (!applyErrors(f, err.fields)) toast(err.message, 'error');
        save.disabled = false;
      }
    });
  }

  function openEdit(u) {
    const f = {
      name: field({ label: 'Nombre', control: textInput(u.name, { maxlength: '80' }) }),
      role: field({ label: 'Rol', hint: 'Al cambiar el rol se cierra su sesión para que el permiso nuevo se aplique ya.', control: select(roleOptions, u.tenantRole ?? 'employee') }),
      active: field({ label: 'Estado', hint: 'Un usuario desactivado no puede entrar, pero su historial se conserva.', control: select([{ value: 'true', label: 'Activo' }, { value: 'false', label: 'Desactivado' }], String(u.active)) }),
    };
    const form = h('form', { id: 'user-form', novalidate: true }, h('div', { class: 'form-grid' }, Object.values(f).map((x) => x.el)));
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'user-form' }, 'Guardar cambios');
    const { close } = openDialog({ title: `Editar a ${u.name}`, body: form, footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save] });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      save.disabled = true;
      try {
        await api.updateUser(u.id, { name: f.name.control.value, role: f.role.control.value, active: f.active.control.value === 'true' });
        close(); toast('Usuario actualizado'); load();
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (!applyErrors(f, err.fields)) toast(err.message, 'error');
        save.disabled = false;
      }
    });
  }

  function openReset(u) {
    const f = { password: field({ label: 'Contraseña nueva', hint: 'Se cerrarán todas sus sesiones abiertas.', control: pw('new-password') }) };
    const form = h('form', { id: 'user-form', novalidate: true }, f.password.el);
    const save = h('button', { class: 'btn btn-primary', type: 'submit', form: 'user-form' }, 'Restablecer');
    const { close } = openDialog({ title: `Contraseña de ${u.name}`, body: form, footer: [h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancelar'), save] });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      save.disabled = true;
      try {
        await api.resetUserPassword(u.id, { password: f.password.control.value });
        close(); toast('Contraseña restablecida');
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (!applyErrors(f, err.fields)) toast(err.message, 'error');
        save.disabled = false;
      }
    });
  }

  load();
}
