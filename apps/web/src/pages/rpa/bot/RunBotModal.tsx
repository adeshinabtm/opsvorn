import { useQueryClient } from '@tanstack/react-query';
import { Database, Play } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { RpaBot, RpaPriority } from '@shared/rpa';
import { Field, NumberInput, SegmentedControl, Select } from '../../../components/form';
import { Modal } from '../../../components/overlay';
import { Button } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { pluralize } from '../../../lib/format';
import { toast } from '../../../lib/toast';
import { rpaApi, useRpaDatasets } from '../api';
import { filledInputs, InputValuesForm, missingInputs } from '../InputsForm';

const PRIORITIES = [
  { value: 'low', label: 'Low' },
  { value: 'normal', label: 'Normal' },
  { value: 'high', label: 'High' },
];

/** Starts the published version once with chosen inputs, or once per row of a dataset. */
export function RunBotModal({ bot, open, onClose }: { bot: RpaBot; open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const datasets = useRpaDatasets();
  const inputs = bot.published?.inputs ?? [];
  const [mode, setMode] = useState<'once' | 'dataset'>('once');
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [priority, setPriority] = useState<RpaPriority>(bot.settings.priority);
  const [datasetId, setDatasetId] = useState('');
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [limit, setLimit] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);

  const dataset = datasets.data?.find((d) => d.id === datasetId);
  const columns = dataset?.columns.map((c) => c.name) ?? [];
  const columnFor = (name: string) => mapping[name] ?? (columns.includes(name) ? name : '');
  const unmapped = inputs.filter((i) => !columnFor(i.name));

  const start = async () => {
    setTried(true);
    if (mode === 'once') {
      if (missingInputs(inputs, values).length) return;
      setBusy(true);
      try {
        const run = await rpaApi.startRun(bot.id, { inputs: filledInputs(inputs, values), priority });
        void qc.invalidateQueries({ queryKey: ['rpa'] });
        toast.success(`Run #${run.number} queued`);
        onClose();
        navigate(`/rpa/runs/${run.id}`);
      } catch (err) {
        toast.error('Could not start the run', { description: errorMessage(err) });
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!datasetId) return;
    if (missingInputs(unmapped, values).length) return;
    setBusy(true);
    try {
      const map: Record<string, string> = {};
      for (const i of inputs) if (columnFor(i.name)) map[i.name] = columnFor(i.name);
      const r = await rpaApi.startBatch(bot.id, { datasetId, inputs: filledInputs(unmapped, values), mapping: map, limit: limit ?? undefined, priority });
      void qc.invalidateQueries({ queryKey: ['rpa'] });
      toast.success(`${pluralize(r.runs, 'run')} queued`, { description: r.skipped ? `${pluralize(r.skipped, 'more row')} left out by the limit.` : `One run per row of “${dataset?.name}”.` });
      onClose();
    } catch (err) {
      toast.error('Could not start the batch', { description: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Run ${bot.name}`}
      description={bot.publishedVersion ? `Runs published version ${bot.publishedVersion}. Unpublished draft changes are not included.` : undefined}
      icon={<Play />}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Play className="size-3.5" />} loading={busy} disabled={mode === 'dataset' && !datasetId} onClick={() => void start()}>
            {mode === 'once' ? 'Start run' : dataset ? `Start ${Math.min(limit ?? dataset.rowCount, dataset.rowCount, 1000)} runs` : 'Start runs'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <SegmentedControl<'once' | 'dataset'>
          value={mode}
          onChange={setMode}
          options={[
            { value: 'once', label: 'Run once', icon: <Play className="size-3.5" /> },
            { value: 'dataset', label: 'Once per dataset row', icon: <Database className="size-3.5" /> },
          ]}
        />
        {mode === 'dataset' && (
          <div className="flex flex-col gap-4 rounded-lg border border-zinc-800 p-3.5">
            <div className="grid gap-3 sm:grid-cols-[1fr_9rem]">
              <Field label="Dataset" required>
                <Select
                  value={datasetId}
                  onChange={(e) => {
                    setDatasetId(e.target.value);
                    setMapping({});
                  }}
                  placeholder="Choose a dataset"
                  options={(datasets.data ?? []).map((d) => ({ value: d.id, label: `${d.name} (${pluralize(d.rowCount, 'row')})` }))}
                />
              </Field>
              <Field label="At most" hint="Up to 1,000">
                <NumberInput value={limit} onChange={setLimit} min={1} max={1000} placeholder="All rows" />
              </Field>
            </div>
            {dataset && inputs.length > 0 && (
              <div className="flex flex-col gap-2">
                <p className="text-xs font-medium text-zinc-300">Fill each input from a column</p>
                {inputs.map((i) => (
                  <div key={i.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-3">
                    <span className="truncate font-mono text-xs text-zinc-300">{i.name}</span>
                    <Select
                      inputSize="sm"
                      value={columnFor(i.name)}
                      onChange={(e) => setMapping({ ...mapping, [i.name]: e.target.value })}
                      options={[{ value: '', label: 'Same value for every run' }, ...columns.map((c) => ({ value: c, label: `Column: ${c}` }))]}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {(mode === 'once' || unmapped.length > 0) && (
          <div className="flex flex-col gap-2">
            {mode === 'dataset' && <p className="text-xs font-medium text-zinc-300">Values for every run</p>}
            <InputValuesForm
              inputs={mode === 'once' ? inputs : unmapped}
              values={values}
              onChange={setValues}
              datasets={datasets.data ?? []}
              vaultNames={bot.vaultEntries}
              showErrors={tried}
            />
          </div>
        )}
        <Field label="Priority" hint="Higher priority runs take the next free browser slot first.">
          <SegmentedControl<RpaPriority> size="sm" value={priority} onChange={setPriority} options={PRIORITIES as Array<{ value: RpaPriority; label: string }>} />
        </Field>
      </div>
    </Modal>
  );
}
