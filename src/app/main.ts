import '@fontsource-variable/inter/index.css';
import '@fontsource-variable/jetbrains-mono/index.css';
import './styles.css';
import { h } from './dom.ts';
import { createLiveView } from './live-view.ts';

const app = document.getElementById('app')!;
const live = createLiveView();
app.append(
  h(
    'header',
    { class: 'topbar' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-mark', 'aria-hidden': 'true' }), h('strong', { text: 'NEXUS' }), h('span', { class: 'brand-tag', text: 'A chart that can explain itself' })),
  ),
  h('main', { class: 'content' }, live.root),
);
