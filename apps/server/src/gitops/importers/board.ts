import type { WidgetLayout } from '../../shared/dashboards';
import { conditionText, type QueryResult } from './columns';
import { Untranslatable } from './promparse';
import { durationText } from './promql';
import { drawResult, type Look, untranslated, type WidgetDraft } from './widgets';

const ROWS_LEFT_OUT = 'left out rows unless';

/** The widgets of one dashboard of another tool while its tiles are translated. */
export class Board {
  readonly widgets: WidgetDraft[] = [];
  readonly todos = new Set<string>();
  private queries = 0;
  private readonly ranges = new Map<string, number>();

  /** A tile whose queries translate, or a note with the reason and the queries. */
  data(title: string, layout: WidgetLayout, look: Look, sources: string[], translate: () => QueryResult, old = false): void {
    try {
      const r = translate();
      if (r.alerts === 'count') return void this.widgets.push({ type: 'monitor_summary', title: title || 'Alerts', layout, options: { display: 'counts' } });
      if (r.alerts) return void this.widgets.push({ type: 'alert_list', title: title || 'Open alerts', layout, options: { status: 'open', limit: 25 } });
      // Tiles from before there were expressions have their limits in nanoseconds.
      if (old && look.formats && r.columns[0]?.scale === 1000 && r.columns[0].unit === 'millisecond') look.formats = look.formats.map((f) => ({ ...f, value: f.value / 1000 }));
      const shown = title || r.columns.map((c) => c.name).slice(0, 3).join(', ') || 'Untitled';
      const left = r.conditions.map((any) => any.map(conditionText).join(' or ')).join(' and ');
      this.widgets.push(drawResult(shown, layout, r, look, this.todos));
      r.todos.forEach((t) => this.todos.add(t));
      if (left) this.todos.add(`"${shown}" ${ROWS_LEFT_OUT} ${left}; the widget shows all of them`);
    } catch (err) {
      if (!(err instanceof Untranslatable)) throw err;
      this.widgets.push(untranslated(title || 'Untitled', layout, err.message, sources));
    }
  }

  /** The time range that a tile has for itself. */
  range(seconds: number | null | undefined): void {
    this.queries++;
    if (seconds) this.ranges.set(durationText(seconds), (this.ranges.get(durationText(seconds)) ?? 0) + 1);
  }

  /** The dashboard's range: its own, or the one that all its tiles have. */
  chosenRange(own?: number | null): string | undefined {
    const [only, ...others] = [...this.ranges];
    if (only && !others.length && only[1] === this.queries) return only[0];
    if (only) this.todos.add(`Some tiles had their own time range (${[...this.ranges.keys()].join(', ')}); in Opsvorn the range of the dashboard applies to all of them`);
    return own ? durationText(own) : undefined;
  }
}
