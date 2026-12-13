import type { CandleInfo, DataQualityEvent } from '../../core/index.ts';
import { h, setText } from '../dom.ts';
import { investigate } from '../handoff.ts';
import { candleRows, definitionList, section } from '../widgets.ts';
import type { WorkspaceDestination } from './types.ts';

export const liveDestination: WorkspaceDestination = {
  id: 'live',
  label: 'Live Charts',
  short: 'Live',
  icon: 'M3 17l5-6 4 3 6-8 3 4',
  description: 'Real-time candles with hover inspection and data quality tracking.',
  mount(ws) {
    const title = h('h2', { class: 'inspect-title', text: 'Candle inspection' });
    const body = h('div');
    const note = h('p', { class: 'inspect-note', text: 'Hover, tap or use the arrow keys to inspect a candle. Select one to open its autopsy.' });
    const autopsyBtn = h('button', { type: 'button', class: 'btn btn-accent', text: 'Open Candle Autopsy', hidden: true });
    const quality = h('ol', { class: 'quality-list', 'aria-label': 'Data quality events' });
    const forensicBtn = h('button', { type: 'button', class: 'btn', text: 'Investigate in Flight Recorder', hidden: true, title: 'See every retained event that built this candle' });
    const inspect = h('section', { class: 'panel' }, title, body, note, h('div', { class: 'fr-actions' }, autopsyBtn, forensicBtn));
    ws.slots.panel.append(inspect, section('Data quality', quality));
    let selected: CandleInfo | null = null;

    const renderCandle = (info: CandleInfo | null, mode: 'hover' | 'selected') => {
      if (!info) {
        body.replaceChildren();
        note.hidden = false;
        autopsyBtn.hidden = true;
        forensicBtn.hidden = true;
        setText(title, 'Candle inspection');
        return;
      }
      body.replaceChildren(definitionList(candleRows(info, ws.meta().precision, ws.interval().ms)));
      note.hidden = true;
      autopsyBtn.hidden = !selected;
      forensicBtn.hidden = !selected;
      setText(title, mode === 'selected' ? 'Selected candle' : 'Hovered candle');
    };

    const renderQuality = () => {
      const events = ws.chart.getQualityEvents().slice(-30).reverse();
      if (!events.length) {
        quality.replaceChildren(h('li', { class: 'empty', text: 'No data quality events yet.' }));
        return;
      }
      quality.replaceChildren(
        ...events.map((q: DataQualityEvent) =>
          h('li', { class: `q-${q.kind}` }, h('span', { class: 'q-kind', text: q.kind }), h('span', { class: 'q-detail', text: q.detail }), h('time', { class: 'q-time mono', text: new Date(q.at).toLocaleTimeString() })),
        ),
      );
    };

    autopsyBtn.addEventListener('click', () => selected && ws.openAutopsy(selected.candle.time));
    forensicBtn.addEventListener('click', () => selected && investigate({ stream: 'market', symbol: ws.meta().symbol, interval: ws.interval().id, candleTime: selected.candle.time }));
    const offs = [
      ws.chart.subscribe('crosshair', (info) => renderCandle(info ?? selected, info ? 'hover' : 'selected')),
      ws.chart.subscribe('select', (info) => {
        selected = info;
        renderCandle(info, 'selected');
      }),
      ws.chart.subscribe('reset', () => {
        selected = null;
        renderCandle(null, 'hover');
      }),
      ws.onChange(renderQuality),
    ];
    renderQuality();
    return {
      destroy() {
        for (const off of offs) off();
      },
    };
  },
};
