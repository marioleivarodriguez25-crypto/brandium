// Arranque de la demo: servidor en memoria (sembrado) → cuentas de prueba → interfaz real.
const accounts = [
  { label: 'Propietario', email: 'propietario@brandium.demo', note: 'Todo: usuarios, ajustes, actividad y datos.' },
  { label: 'Gestor', email: 'gestor@brandium.demo', note: 'Crea y edita datos; no administra usuarios.' },
  { label: 'Solo lectura', email: 'lectura@brandium.demo', note: 'Consulta, informes, Brandium AI y simulador.' },
];
const PASSWORD = 'Demo-brandium-26';

const view = document.getElementById('view');
view.textContent = 'Preparando la demo…';
await import('./server.js');
await window.__demoReady;
const { api } = await import('./js/api.js');

window.__BRANDIUM_DEMO__ = {
  decorate(root, onDone) {
    const box = document.createElement('div');
    box.className = 'demo-accounts';
    const h2 = document.createElement('h2');
    h2.textContent = 'Demo · entra con una cuenta de prueba';
    box.append(h2);
    for (const a of accounts) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn demo-account';
      b.innerHTML = '<span><strong></strong><small></small></span><span>Entrar →</span>';
      b.querySelector('strong').textContent = a.label;
      b.querySelector('small').textContent = `${a.email} · ${a.note}`;
      b.addEventListener('click', async () => onDone((await api.login({ email: a.email, password: PASSWORD })).user));
      box.append(b);
    }
    root.querySelector('.auth-card')?.append(box);
  },
};

const bar = document.createElement('div');
bar.className = 'demo-bar';
bar.append('DEMO · datos ficticios · todo funciona (crear, editar, usuarios, permisos) pero vive solo en esta pestaña y se reinicia al recargar.');
const reset = document.createElement('button');
reset.type = 'button';
reset.textContent = 'Reiniciar demo';
reset.addEventListener('click', () => location.reload());
bar.append(reset);
document.body.append(bar);

await import('./js/main.js');
