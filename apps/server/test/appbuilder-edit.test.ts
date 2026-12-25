import { describe, expect, it } from 'vitest';
import { emptyAppDefinition, lintApp, lintErrors, type AppComponent, type AppDefinition } from '../src/shared/appbuilder';
import {
  addComponent,
  descendantsOf,
  duplicateComponents,
  moveComponent,
  removeComponents,
  renameEntity,
  renameError,
  renameInExpression,
  renameInTemplate,
  setLayout,
} from '../src/shared/appbuilder-edit';

const comp = (id: string, type: string, layout: Partial<AppComponent['layout']>, extra: Partial<AppComponent> = {}): AppComponent => ({
  id,
  type,
  layout: { x: 0, y: 0, w: 4, h: 2, ...layout },
  props: {},
  ...extra,
});

function sample(): AppDefinition {
  return {
    ...emptyAppDefinition(),
    components: [
      comp('table1', 'table', { w: 12, h: 6 }, { props: { data: '{{ alerts.data }}', title: 'Alerts in table1' } }),
      comp('form1', 'form', { y: 6, w: 6, h: 5 }, {
        events: [{ event: 'submit', actions: [{ type: 'run', query: 'ack', onSuccess: [{ type: 'resetForm', form: 'form1' }, { type: 'setState', key: 'picked', value: '{{ note1.value }}' }] }] }],
      }),
      comp('note1', 'textInput', { w: 6, h: 2 }, { parent: 'form1', props: { label: '{{ table1.selectedRow.summary }}' } }),
      comp('modal1', 'modal', { w: 12, h: 4 }),
    ],
    queries: [
      { id: 'alerts', provider: 'opsvorn.alerts.list', inputs: { status: 'open' }, trigger: 'load' },
      { id: 'ack', provider: 'opsvorn.alert.ack', inputs: { alertId: '{{ table1.selectedRow.id }}', note: "{{ note1.value + ' (table1)' }}" }, trigger: 'manual' },
    ],
    state: [{ name: 'picked', initial: null }],
  };
}

describe('renaming', () => {
  it('rewrites root references only, never members, object keys, strings or lambda-bound names', () => {
    expect(renameInExpression('table1.selectedRow.id', 'table1', 'grid', 'component')).toBe('grid.selectedRow.id');
    expect(renameInExpression('x.table1 + table1', 'table1', 'grid', 'component')).toBe('x.table1 + grid');
    expect(renameInExpression("{ table1: table1.value, b: 'table1' }", 'table1', 'grid', 'component')).toBe("{ table1: grid.value, b: 'table1' }");
    expect(renameInExpression('flag ? table1 : 0', 'table1', 'grid', 'component')).toBe('flag ? grid : 0');
    expect(renameInExpression('map(rows, (table1) => table1.id)', 'table1', 'grid', 'component')).toBe('map(rows, (table1) => table1.id)');
    expect(renameInExpression('table10 + table1', 'table1', 'grid', 'component')).toBe('table10 + grid');
  });

  it('only touches the inside of {{ }} in templates', () => {
    expect(renameInTemplate('table1 has {{ table1.data.length }} rows', 'table1', 'grid', 'component')).toBe('table1 has {{ grid.data.length }} rows');
    expect(renameInTemplate('{{ { a: "}}" } }} and {{ table1 }}', 'table1', 'grid', 'component')).toBe('{{ { a: "}}" } }} and {{ grid }}');
    expect(renameInTemplate('{{ broken ', 'broken', 'fixed', 'component')).toBe('{{ broken ');
  });

  it('renames state as state.name and state["name"]', () => {
    expect(renameInExpression("state.picked + state['picked'] + picked + x.state.picked", 'picked', 'chosen', 'state')).toBe(
      "state.chosen + state['chosen'] + picked + x.state.picked",
    );
  });

  it('renames a component everywhere it is referenced, including parents and actions', () => {
    const def = renameEntity(renameEntity(sample(), 'component', 'table1', 'alertTable'), 'component', 'form1', 'ackForm');
    expect(def.components.map((c) => c.id)).toEqual(['alertTable', 'ackForm', 'note1', 'modal1']);
    expect(def.components[0]!.props.title).toBe('Alerts in table1');
    expect(def.components[2]!.parent).toBe('ackForm');
    expect(def.components[2]!.props.label).toBe('{{ alertTable.selectedRow.summary }}');
    const run = def.components[1]!.events![0]!.actions[0]!;
    expect(run.type === 'run' && run.onSuccess?.[0]).toEqual({ type: 'resetForm', form: 'ackForm' });
    expect(def.queries[1]!.inputs).toEqual({ alertId: '{{ alertTable.selectedRow.id }}', note: "{{ note1.value + ' (table1)' }}" });
    expect(lintErrors(lintApp(def))).toEqual([]);
  });

  it('renames queries and state variables with their actions', () => {
    let def = renameEntity(sample(), 'query', 'ack', 'ackAlert');
    def = renameEntity(def, 'state', 'picked', 'chosen');
    const run = def.components[1]!.events![0]!.actions[0]!;
    expect(run.type === 'run' && run.query).toBe('ackAlert');
    expect(run.type === 'run' && run.onSuccess?.[1]).toEqual({ type: 'setState', key: 'chosen', value: '{{ note1.value }}' });
    expect(def.state[0]!.name).toBe('chosen');
    expect(lintErrors(lintApp(def))).toEqual([]);
  });

  it('refuses names that are taken, reserved or invalid', () => {
    const def = sample();
    expect(renameError(def, 'component', 'table1', 'alerts')).toMatch(/query is already named/);
    expect(renameError(def, 'query', 'ack', 'form1')).toMatch(/component is already named/);
    expect(renameError(def, 'component', 'table1', 'state')).toMatch(/reserved/);
    expect(renameError(def, 'component', 'table1', '1table')).toMatch(/must start/);
    expect(renameError(def, 'state', 'picked', 'other')).toBeNull();
  });
});

describe('layout edits', () => {
  it('pushes overlapped components down when a component moves or grows', () => {
    let def = moveComponent(sample(), 'form1', { parent: null, x: 0, y: 2 });
    const at = (d: AppDefinition, id: string) => d.components.find((c) => c.id === id)!.layout;
    expect(at(def, 'form1')).toMatchObject({ x: 0, y: 2 });
    expect(at(def, 'table1').y).toBe(7);
    def = setLayout(def, 'form1', { w: 40, h: 0 });
    expect(at(def, 'form1')).toMatchObject({ w: 12, h: 1 });
    expect(at(def, 'note1')).toEqual(sample().components[2]!.layout);
  });

  it('moves components between grids and refuses cycles and nested modals', () => {
    const def = moveComponent(sample(), 'table1', { parent: 'form1', x: 0, y: 3 });
    expect(def.components[0]).toMatchObject({ parent: 'form1', layout: { y: 3 } });
    expect(moveComponent(sample(), 'form1', { parent: 'note1' })).toEqual(sample());
    expect(moveComponent(sample(), 'modal1', { parent: 'form1' })).toEqual(sample());
    const back = moveComponent(def, 'table1', { parent: null, x: 0, y: 0 });
    expect(back.components[0]!.parent).toBeUndefined();
  });

  it('adds Opsvorn components with a bound query and tab children to a tab', () => {
    const added = addComponent(emptyAppDefinition(), 'alertList');
    expect(added.queryId).toBe('alerts1');
    expect(added.def.queries[0]).toMatchObject({ id: 'alerts1', provider: 'opsvorn.alerts.list', trigger: 'load' });
    expect(added.def.components[0]!.props.data).toBe('{{ alerts1.data }}');
    const tabs = addComponent(added.def, 'tabs');
    const inner = addComponent(tabs.def, 'stat', { parent: tabs.id });
    const tabValue = (tabs.def.components.find((c) => c.id === tabs.id)!.props.tabs as Array<{ value: string }>)[0]!.value;
    expect(inner.def.components.find((c) => c.id === inner.id)).toMatchObject({ parent: tabs.id, slot: tabValue, layout: { y: 0 } });
    expect(addComponent(inner.def, 'stat').def.components.at(-1)!.layout.y).toBeGreaterThan(0);
    expect(lintErrors(lintApp(inner.def))).toEqual([]);
  });

  it('duplicates a form with its inputs, pointing copied references at the copies', () => {
    const { def, ids } = duplicateComponents(sample(), ['form1', 'note1']);
    expect(ids).toEqual(['form2']);
    const copy = def.components.find((c) => c.id === 'form2')!;
    expect(copy.layout.y).toBe(11);
    expect(def.components.find((c) => c.id === 'note2')).toMatchObject({ parent: 'form2', props: { label: '{{ table1.selectedRow.summary }}' } });
    const run = copy.events![0]!.actions[0]!;
    expect(run.type === 'run' && run.onSuccess).toEqual([
      { type: 'resetForm', form: 'form2' },
      { type: 'setState', key: 'picked', value: '{{ note2.value }}' },
    ]);
    expect(lintErrors(lintApp(def))).toEqual([]);
  });

  it('removes components with everything inside them', () => {
    expect(descendantsOf(sample(), 'form1')).toEqual(['note1']);
    expect(removeComponents(sample(), ['form1']).components.map((c) => c.id)).toEqual(['table1', 'modal1']);
  });
});
