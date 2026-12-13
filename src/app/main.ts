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
import { enterView, sheetIn } from './motion.ts';
import { setSyntheticForensics } from './investigation.ts';
import { installTooltips } from './tooltip.ts';
import { CHAOS_META } from '../intelligence/chaos.ts';
import { createChaosView, type ChaosView } from './views/chaos-view.ts';
import { mountEngineRoom } from './views/engine-room.ts';
import { mountOverview } from './views/overview.ts';
import { createWorkspace, type Workspace } from './workspace.ts';

interface FullDestination {
  readonly id: string;
  readonly label: string;
  readonly short: string;
  readonly icon: string;
  readonly description: string;
  readonly full: true;
}

const OVERVIEW: FullDestination = { id: 'overview', label: 'Overview', short: 'Overview', icon: 'M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z', description: 'The market, the engine and every tool at a glance.', full: true };
const CHAOS: FullDestination = { id: 'chaos-lab', label: 'Chaos Lab', short: 'Chaos', icon: 'M13 2L4 14h7l-1 8 9-12h-7z', description: 'Break the engine on purpose with a labelled synthetic test stream.', full: true };
const ENGINE: FullDestination = { id: 'engine-room', label: 'Engine Room', short: 'Engine', icon: 'M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', description: 'Live pipeline counters for every stage of the engine.', full: true };

type Destination = WorkspaceDestination | FullDestination;
const DESTINATIONS: readonly Destination[] = [OVERVIEW, liveDestination, timeMachineDestination, volatilityDestination, flightRecorderDestination, CHAOS, ENGINE];
const TAB_IDS = ['overview', 'live', 'time-machine', 'chaos-lab'];
const MORE_ICON = 'M5 12h.01M12 12h.01M19 12h.01';

function navIcon(path: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', path);
  p.setAttribute('fill', 'none');
  p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', path === MORE_ICON ? '3' : '1.8');
  p.setAttribute('stroke-linecap', 'round');
  p.setAttribute('stroke-linejoin', 'round');
  svg.append(p);
  return svg;
}

const app = document.getElementById('app')!;
const ws: Workspace = createWorkspace();
const drawer = createAutopsyDrawer(ws, document.body);
ws.setAutopsyHandler((t) => drawer.open(t));
installTooltips();
setSyntheticForensics(() => (chaos ? { recorder: chaos.recorder, chart: chaos.chart, meta: () => chaos!.chart.getState().meta ?? CHAOS_META, interval: () => chaos!.chart.getState().interval } : null));

const fullHost = h('div', { class: 'full-host', hidden: true });
let chaos: ChaosView | null = null;
const main = h('main', { class: 'content', id: 'main', tabindex: '-1' });
const navLinks = DESTINATIONS.map((d) => h('a', { href: `#/${d.id}`, class: 'nav-link', 'data-id': d.id, title: d.description }, navIcon(d.icon), h('span', { class: 'nav-label', text: d.label })));
const tabLinks = DESTINATIONS.filter((d) => TAB_IDS.includes(d.id)).map((d) => h('a', { href: `#/${d.id}`, class: 'tab-link', 'data-id': d.id }, navIcon(d.icon), h('span', { text: d.short })));
const moreBtn = h('button', { type: 'button', class: 'tab-link', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', 'aria-controls': 'more-sheet' }, navIcon(MORE_ICON), h('span', { text: 'More' }));
const sheetLinks = DESTINATIONS.map((d) => h('a', { href: `#/${d.id}`, class: 'sheet-link', 'data-id': d.id }, navIcon(d.icon), h('span', { class: 'sheet-text' }, h('strong', { text: d.label }), h('span', { text: d.description }))));
const sheet = h('div', { class: 'sheet', id: 'more-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'All destinations', hidden: true }, h('div', { class: 'sheet-grip', 'aria-hidden': 'true' }), ...sheetLinks);
const sheetScrim = h('div', { class: 'scrim', hidden: true });
const viewTitle = h('div', { class: 'view-title' });
const skipLink = h('a', { class: 'skip-link', href: '#main', text: 'Skip to content' });
const pageHeading = h('h1', { class: 'sr-only' });
const viewDesc = h('p', { class: 'view-desc' });

app.append(
  skipLink,
  h(
    'nav',
    { class: 'sidebar', 'aria-label': 'Primary' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }), h('strong', { text: 'NEXUS' })),
    h('p', { class: 'brand-tag', text: 'A chart that can explain itself' }),
    h('div', { class: 'nav-list' }, ...navLinks),
    h('p', { class: 'sidebar-foot', text: 'Charting engine built from scratch on Canvas 2D. Market data by Twelve Data.' }),
  ),
  h('header', { class: 'topbar' }, h('div', { class: 'brand' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }), h('strong', { text: 'NEXUS' })), h('div', { class: 'topbar-view' }, viewTitle, viewDesc)),
  main,
  h('nav', { class: 'tabbar', 'aria-label': 'Primary mobile' }, ...tabLinks, moreBtn),
);
document.body.append(sheetScrim, sheet);
main.append(pageHeading, ws.root, fullHost);

const closeSheet = (restore = true) => {
  if (sheet.hidden) return;
  sheet.hidden = true;
  sheetScrim.hidden = true;
  moreBtn.setAttribute('aria-expanded', 'false');
  if (restore) moreBtn.focus();
};
moreBtn.addEventListener('click', () => {
  if (!sheet.hidden) return closeSheet();
  sheet.hidden = false;
  sheetScrim.hidden = false;
  moreBtn.setAttribute('aria-expanded', 'true');
  sheetIn(sheet);
  (sheet.querySelector('[aria-current="page"]') as HTMLElement | null ?? sheetLinks[0]).focus();
});
sheetScrim.addEventListener('click', () => closeSheet());
sheet.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const first = sheetLinks[0];
  const last = sheetLinks[sheetLinks.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});
skipLink.addEventListener('click', (e) => {
  e.preventDefault();
  main.focus();
});
sheet.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).closest('a')) closeSheet(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSheet();
});

let mounted: MountedDestination | null = null;
let currentId = '';
let firstRoute = true;

function route(): void {
  const id = location.hash.replace(/^#\/?/, '') || 'overview';
  const dest = DESTINATIONS.find((d) => d.id === id) ?? DESTINATIONS[0];
  if (dest.id === currentId) return;
  currentId = dest.id;
  mounted?.destroy();
  mounted = null;
  drawer.close();
  ws.slots.panel.replaceChildren();
  ws.slots.timeline.replaceChildren();
  ws.slots.timeline.hidden = true;
  ws.root.dataset.view = dest.id;
  chaos?.hide();
  viewTitle.textContent = dest.label;
  pageHeading.textContent = dest.label;
  viewDesc.textContent = dest.description;
  document.title = `${dest.label} · NEXUS`;
  for (const a of [...navLinks, ...tabLinks, ...sheetLinks]) {
    if (a.dataset.id === dest.id) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  moreBtn.classList.toggle('active', !TAB_IDS.includes(dest.id));
  const isFull = 'full' in dest;
  ws.root.hidden = isFull;
  fullHost.hidden = !isFull;
  if (!isFull) {
    mounted = (dest as WorkspaceDestination).mount(ws);
    enterView(ws.slots.panel);
  } else if (dest.id === 'chaos-lab') {
    if (!chaos) {
      chaos = createChaosView();
      fullHost.append(chaos.root);
    }
    chaos.show();
    enterView(chaos.root);
  } else if (dest.id === 'engine-room') {
    mounted = mountEngineRoom(fullHost, ws, () => chaos);
    enterView(fullHost.lastElementChild!);
  } else {
    mounted = mountOverview(fullHost, ws, () => chaos);
  }
  pageHeading.hidden = isFull && fullHost.querySelector('h1') !== null;
  if (!firstRoute) main.focus({ preventScroll: true });
  firstRoute = false;
}

window.addEventListener('hashchange', route);
route();
