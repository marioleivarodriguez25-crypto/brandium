// Copia de seguridad y restauración (solo propietario).
import { api, ApiError } from '../api.js';
import { h, clear, dateTime } from '../dom.js';
import { confirmDialog, errorState, loadingState, toast } from '../ui.js';

const mb = (n) => `${(n / 1048576).toFixed(1).replace('.', ',')} MB`;

export function mount(container) {
  const root = h('div', { class: 'stack' }, loadingState());
  container.append(root);

  async function load() {
    try {
      draw(await api.backupStatus());
    } catch (e) {
      clear(root).append(errorState(e, () => { clear(root).append(loadingState()); load(); }));
    }
  }

  function draw(st) {
    const file = h('input', { class: 'input', type: 'file', accept: '.db,.sqlite,application/octet-stream', 'aria-label': 'Fichero de copia de seguridad' });
    const restoreBtn = h('button', { class: 'btn btn-danger', type: 'button', disabled: !st.restoreAvailable }, 'Preparar restauración');
    restoreBtn.addEventListener('click', async () => {
      const f = file.files?.[0];
      if (!f) return toast('Elige primero el fichero de la copia.', 'error');
      const sure = await confirmDialog({
        title: 'Restaurar esta copia',
        message: [
          `Vas a preparar la restauración de “${f.name}” (${mb(f.size)}).`,
          'Al reiniciar Brandium, los datos actuales se sustituirán por los de la copia (usuarios incluidos) y se cerrarán todas las sesiones. Antes se guarda una copia de los datos actuales junto a la base de datos.',
          'Hasta que reinicies, no cambia nada.',
        ],
        confirmLabel: 'Preparar restauración',
        danger: true,
      });
      if (!sure) return;
      restoreBtn.disabled = true;
      try {
        const res = await api.stageRestore(f);
        const c = res.check.counts;
        toast(`Copia válida (${c.ingredients} ingredientes, ${c.recipes} recetas, ${c.purchases} compras). Reinicia Brandium para aplicarla.`);
        load();
      } catch (e) {
        toast(e instanceof ApiError ? e.message : 'No se pudo subir la copia', 'error');
        restoreBtn.disabled = false;
      }
    });

    clear(root).append(
      ...(st.pending
        ? [h('div', { class: 'notice warn' },
            h('strong', null, 'Hay una restauración preparada. '), `Se subió ${dateTime(st.pending.stagedAt)} (${mb(st.pending.sizeBytes)}) y se aplicará la próxima vez que se inicie Brandium. `,
            h('button', { class: 'btn btn-sm', type: 'button', onClick: async () => { await api.cancelRestore(); toast('Restauración cancelada'); load(); } }, 'Cancelar restauración'))]
        : []),
      h('section', { class: 'card-pad stack' },
        h('h3', null, 'Descargar una copia'),
        h('p', { class: 'muted' }, 'Una copia completa y consistente de todos los datos: ingredientes, recetas, compras, finanzas, usuarios y registro. Hazla antes de cambios grandes y guárdala fuera de este equipo.'),
        h('div', { class: 'notice warn' }, 'La copia contiene todos tus datos y las contraseñas cifradas de los usuarios. Trátala como información confidencial.'),
        st.downloadAvailable === false
          ? h('div', { class: 'notice' }, 'No disponible en la demo: aquí los datos viven solo en esta pestaña.')
          : h('div', null, h('a', { class: 'btn btn-primary', href: '/api/backup', download: '' }, 'Descargar copia de seguridad'))),
      h('section', { class: 'card-pad stack' },
        h('h3', null, 'Restaurar una copia'),
        st.restoreAvailable
          ? h('p', { class: 'muted' }, 'Elige un fichero descargado antes desde aquí. Se comprueba que está íntegro y que es de Brandium; la restauración se aplica al reiniciar el servidor, nunca en caliente.')
          : h('p', { class: 'muted' }, 'No disponible: este servidor usa una base de datos en memoria.'),
        h('div', { class: 'toolbar-filters' }, file, restoreBtn)),
      h('p', { class: 'muted' }, `Versión del esquema de datos: ${st.schemaVersion}.`),
    );
  }

  load();
}
