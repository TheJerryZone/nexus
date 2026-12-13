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
import { createChaosView, type ChaosView } from './views/chaos-view.ts';
import { mountEngineRoom } from './views/engine-room.ts';
import { createWorkspace } from './workspace.ts';

interface FullDestination {
  readonly id: string;
  readonly label: string;
  readonly short: string;
  readonly icon: string;
  readonly description: string;
  readonly full: true;
}

const FULL: readonly FullDestination[] = [
  { id: 'chaos-lab', label: 'Chaos Lab', short: 'Chaos', icon: 'M13 2L4 14h7l-1 8 9-12h-7z', description: 'Break the engine on purpose with a labelled synthetic test stream.', full: true },
  { id: 'engine-room', label: 'Engine Room', short: 'Engine', icon: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z', description: 'Live pipeline counters for every stage of the engine.', full: true },
];

const DESTINATIONS: readonly (WorkspaceDestination | FullDestination)[] = [liveDestination, timeMachineDestination, volatilityDestination, flightRecorderDestination, ...FULL];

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

const fullHost = h('div', { class: 'full-host', hidden: true });
let chaos: ChaosView | null = null;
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
  h('main', { class: 'content', id: 'main' }, ws.root, fullHost),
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
  mounted = null;
  ws.slots.panel.replaceChildren();
  ws.slots.timeline.replaceChildren();
  ws.slots.timeline.hidden = true;
  ws.root.dataset.view = dest.id;
  chaos?.hide();
  viewTitle.textContent = dest.label;
  viewDesc.textContent = dest.description;
  document.title = `${dest.label} · NEXUS`;
  for (const a of [...navLinks, ...tabLinks]) {
    if (a.dataset.id === dest.id) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  const isFull = 'full' in dest;
  ws.root.hidden = isFull;
  fullHost.hidden = !isFull;
  if (!isFull) {
    mounted = (dest as WorkspaceDestination).mount(ws);
    return;
  }
  if (dest.id === 'chaos-lab') {
    if (!chaos) {
      chaos = createChaosView();
      fullHost.append(chaos.root);
    }
    chaos.show();
  } else {
    mounted = mountEngineRoom(fullHost, ws, () => chaos);
  }
}

window.addEventListener('hashchange', route);
route();
