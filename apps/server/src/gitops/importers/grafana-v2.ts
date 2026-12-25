import { isObject, list, num, str } from './common';
import { obj } from './grafana-query';

type Json = Record<string, unknown>;

const TYPES: Record<string, string> = {
  QueryVariable: 'query', DatasourceVariable: 'datasource', CustomVariable: 'custom', ConstantVariable: 'constant', IntervalVariable: 'interval', TextVariable: 'textbox', AdhocVariable: 'adhoc',
};
const AUTO_HEIGHTS: Record<string, number> = { short: 5, standard: 8, tall: 13 };

/** Earlier versions name a plugin in `kind`, later ones in `group`. */
const plugin = (v: Json) => str(v.group) || (/^(DataQuery|VizConfig)$/.test(str(v.kind)) ? '' : str(v.kind));

function panel(element: Json, name: string): Json {
  const spec = obj(element.spec);
  if (str(element.kind) !== 'Panel') return { type: '', title: str(spec.title) || name, libraryPanel: spec.libraryPanel ?? {} };
  const viz = obj(spec.vizConfig);
  const data = obj(obj(spec.data).spec);
  return {
    id: spec.id,
    type: plugin(viz),
    title: str(spec.title),
    description: str(spec.description),
    options: obj(viz.spec).options,
    fieldConfig: obj(viz.spec).fieldConfig,
    transformations: list(data.transformations).map((t) => ({ ...obj(t.spec), id: str(t.group) || str(obj(t.spec).id) || str(t.kind) })),
    targets: list(data.queries).map((q) => {
      const s = obj(q.spec);
      const query = obj(s.query);
      const type = plugin(query);
      const source = obj(query.datasource ?? s.datasource);
      return { ...obj(query.spec), refId: s.refId, hide: s.hidden, datasource: { type: str(source.type) || type, uid: str(source.uid) || str(source.name) } };
    }),
  };
}

/** Panels of a layout, one below the other; rows and tabs become rows. */
function flatten(layout: Json, elements: Json, path: string[], top: number): Json[] {
  const spec = obj(layout.spec);
  const ref = (item: Json) => {
    const name = str(obj(item.element).name);
    return isObject(elements[name]) ? panel(elements[name], name) : null;
  };
  const nested = [...list(spec.rows), ...list(spec.tabs)];
  if (nested.length) {
    let y = top;
    return nested.flatMap((n) => {
      const s = obj(n.spec);
      const names = [...path, ...(str(s.title) ? [str(s.title)] : [])];
      const inner = flatten(obj(s.layout), elements, names, y + 1);
      const row = inner[0]?.type === 'row' ? [] : [{ type: 'row', title: names.join(' / '), gridPos: { x: 0, y, w: 24, h: 1 } }];
      y = Math.max(y + 1, ...inner.map((p) => (num(obj(p.gridPos).y) ?? 0) + (num(obj(p.gridPos).h) ?? 0)));
      return inner.length ? [...row, ...inner] : [];
    });
  }
  const columns = Math.min(6, Math.max(1, num(spec.maxColumnCount) ?? 3));
  const h = AUTO_HEIGHTS[str(spec.rowHeightMode)] ?? 8;
  const auto = /auto/i.test(str(layout.kind));
  return list(spec.items).flatMap((item, i) => {
    const s = obj(item.spec);
    const p = ref(s);
    if (!p) return [];
    const w = 24 / columns;
    const place = auto
      ? { x: (i % columns) * w, y: Math.floor(i / columns) * h, w, h }
      : { x: num(s.x) ?? 0, y: num(s.y) ?? 0, w: num(s.width) ?? 12, h: num(s.height) ?? 8 };
    return [{ ...p, repeat: str(obj(s.repeat).value) || undefined, gridPos: { ...place, y: place.y + top } }];
  });
}

/** A dashboard in Grafana's newer format, with elements and a layout, as one in the older format. */
export function fromV2(d: Json): Json {
  const time = obj(d.timeSettings);
  return {
    uid: d.uid,
    title: d.title,
    description: d.description,
    tags: d.tags,
    time: { from: time.from, to: time.to },
    templating: {
      list: list(d.variables).map((v) => {
        const s = obj(v.spec);
        const query = obj(s.query);
        return {
          ...s,
          type: TYPES[str(v.kind)] ?? 'query',
          query: str(v.kind) === 'DatasourceVariable' ? str(s.pluginId) : isObject(s.query) ? { ...obj(query.spec), query: obj(query.spec).query ?? s.definition } : s.query,
        };
      }),
    },
    annotations: { list: list(d.annotations).map((a) => ({ ...obj(a.spec), builtIn: obj(a.spec).builtIn ? 1 : 0 })) },
    panels: flatten(obj(d.layout), obj(d.elements), [], 0),
  };
}
