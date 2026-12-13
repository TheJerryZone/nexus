import '@fontsource-variable/inter/index.css';
import '@fontsource-variable/jetbrains-mono/index.css';
import './styles.css';
import { createAutopsyDrawer } from './autopsy.ts';
import { flightRecorderDestination } from './destinations/flight-recorder.ts';
import { liveDestination } from './destinations/live.ts';
import { timeMachineDestination } from './destinations/time-machine.ts';
import type { MountedDestination, WorkspaceDestination } from './destinations/types.ts';
import { volatilityDestination } from './destinations/volatility.ts';
import { h } from './dom.ts';
import { createWorkspace } from './workspace.ts';

const DESTINATIONS: readonly WorkspaceDestination[] = [liveDestination, timeMachineDestination, volatilityDestination, flightRecorderDestination];

function navIcon(path: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', path);
  p.setAttribute('fill', 'none');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '1.8');
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('stroke-linejoin', 'round');
  svg.append(p);
  return svg;
}

const app = document.getElementById('app')!;
const ws = createWorkspace();
const drawer = createAutopsyDrawer(ws, document.body);
ws.setAutopsyHandler((t) => drawer.open(t));

const navLinks = DESTINATIONS.map((d) => h('a', { href: `#/${d.id}`, class: 'nav-link', 'data-id': d.id, title: d.description }, navIcon(d.icon), h('span', { class: 'nav-label', text: d.label })));
const tabLinks = DESTINATIONS.map((d) => h('a', { href: `#/${d.id}`, class: 'tab-link', 'data-id': d.id }, navIcon(d.icon), h('span', { text: d.short })));
const viewTitle = h('h1', { class: 'view-title' });
const viewDesc = h('p', { class: 'view-desc' });

app.append(
  h(
    'nav',
    { class: 'sidebar', 'aria-label': 'Primary' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }), h('strong', { text: 'NEXUS' })),
    h('p', { class: 'brand-tag', text: 'A chart that can explain itself' }),
    h('div', { class: 'nav-list' }, ...navLinks),
  ),
  h('header', { class: 'topbar' }, h('div', { class: 'brand' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }), h('strong', { text: 'NEXUS' })), h('div', { class: 'topbar-view' }, viewTitle, viewDesc)),
  h('main', { class: 'content', id: 'main' }, ws.root),
  h('nav', { class: 'tabbar', 'aria-label': 'Primary' }, ...tabLinks),
);

let mounted: MountedDestination | null = null;
let currentId = '';

function route(): void {
  const id = location.hash.replace(/^#\/?/, '') || 'live';
  const dest = DESTINATIONS.find((d) => d.id === id) ?? DESTINATIONS[0];
  if (dest.id === currentId) return;
  currentId = dest.id;
  mounted?.destroy();
  ws.slots.panel.replaceChildren();
  ws.slots.timeline.replaceChildren();
  ws.slots.timeline.hidden = true;
  ws.root.dataset.view = dest.id;
  viewTitle.textContent = dest.label;
  viewDesc.textContent = dest.description;
  document.title = `${dest.label} · NEXUS`;
  for (const a of [...navLinks, ...tabLinks]) {
    if (a.dataset.id === dest.id) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  mounted = dest.mount(ws);
}

window.addEventListener('hashchange', route);
route();
