// Configuración: contenedor con pestañas según el rol.
import { h } from '../dom.js';
import { canTenant } from '../session.js';
import * as business from './settingsBusiness.js';
import * as users from './settingsUsers.js';
import * as account from './settingsAccount.js';
import * as activity from './settingsActivity.js';
import * as backup from './settingsBackup.js';
import * as companies from './settingsCompanies.js';
import * as billing from './settingsBilling.js';
import * as privacy from './settingsPrivacy.js';
import * as locations from './settingsLocations.js';

const TABS = [
  { id: 'business', label: 'Negocio y objetivos', mod: business },
  { id: 'companies', label: 'Empresa y miembros', mod: companies },
  { id: 'locations', label: 'Locales', mod: locations },
  { id: 'users', label: 'Usuarios y permisos', mod: users, minRole: 'admin' },
  { id: 'account', label: 'Mi cuenta', mod: account },
  { id: 'activity', label: 'Actividad', mod: activity, minRole: 'admin' },
  { id: 'billing', label: 'Facturación', mod: billing },
  { id: 'privacy', label: 'Privacidad', mod: privacy },
  { id: 'backup', label: 'Copia de seguridad', mod: backup, minRole: 'owner' },
];

export function mount(container, tabId) {
  const tabs = TABS.filter((t) => !t.minRole || canTenant(t.minRole));
  const tab = tabs.find((t) => t.id === tabId) ?? tabs[0];
  container.append(
    h('div', { class: 'page-head' }, h('div', null, h('div', { class: 'eyebrow' }, 'Configuración'), h('h1', { class: 'page-title' }, 'Tu negocio, tu equipo y tus datos'), h('p', { class: 'page-sub' }, 'Datos del negocio y objetivos, quién accede y con qué permisos, qué se ha hecho y cómo proteger la información.'))),
    h('nav', { class: 'tabs', 'aria-label': 'Secciones de Configuración' }, tabs.map((t) => h('a', { class: 'tab', href: `#/settings/${t.id}`, 'aria-current': t.id === tab.id ? 'page' : null }, t.label))),
  );
  const content = h('div');
  container.append(content);
  tab.mod.mount(content);
}
