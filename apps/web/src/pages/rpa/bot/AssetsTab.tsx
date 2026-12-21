import { useQueryClient } from '@tanstack/react-query';
import { Download, FileUp, Paperclip, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { RPA_LIMITS, type RpaBot, type RpaFileInfo } from '@shared/rpa';
import { CopyButton, EmptyState, QueryState, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../../components/data';
import { Button, IconButton } from '../../../components/ui';
import { errorMessage } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { confirmDialog } from '../../../lib/confirm';
import { formatBytes } from '../../../lib/format';
import { toast } from '../../../lib/toast';
import { fileUrl, rpaApi, useRpaAssets } from '../api';
import { fileToBase64 } from '../parts';

/** Names the server accepts: letters, digits, spaces and . - _ ( ). */
export function assetName(name: string): string {
  const clean = name
    .replace(/[^\w.\- ()]+/g, '-')
    .replace(/-{2,}/g, '-')
    .trim();
  return (clean || 'file').slice(-120);
}

/** Files the bot can upload into web forms (the Upload file step, "From: Bot asset"). */
export function AssetsTab({ bot }: { bot: RpaBot }) {
  const qc = useQueryClient();
  const canEdit = useCan('responder');
  const assets = useRpaAssets(bot.id);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);

  const upload = async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    let done = 0;
    for (const file of files) {
      if (file.size > RPA_LIMITS.maxAssetBytes) {
        toast.error(`${file.name} is too large`, { description: `Assets are limited to ${formatBytes(RPA_LIMITS.maxAssetBytes)}.` });
        continue;
      }
      const name = assetName(file.name);
      const existing = assets.data?.some((a) => a.name === name);
      if (existing && !(await confirmDialog({ title: `Replace ${name}?`, message: 'The bot will upload the new file from its next run.', confirmLabel: 'Replace' }))) continue;
      try {
        await rpaApi.uploadAsset(bot.id, { name, mime: file.type || undefined, data: await fileToBase64(file) });
        done++;
      } catch (err) {
        toast.error(`Could not upload ${file.name}`, { description: errorMessage(err) });
      }
    }
    setBusy(false);
    if (done) {
      toast.success(done === 1 ? 'File uploaded' : `${done} files uploaded`);
      void qc.invalidateQueries({ queryKey: ['rpa', 'bot', bot.id, 'assets'] });
    }
  };

  const remove = async (file: RpaFileInfo) => {
    const ok = await confirmDialog({
      title: `Delete ${file.name}?`,
      message: 'Runs whose Upload file step uses it will fail until you upload it again.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await rpaApi.deleteAsset(bot.id, file.id);
      void qc.invalidateQueries({ queryKey: ['rpa', 'bot', bot.id, 'assets'] });
      toast.success('File deleted');
    } catch (err) {
      toast.error('Could not delete the file', { description: errorMessage(err) });
    }
  };

  const picker = (
    <>
      <input
        ref={input}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          void upload(files);
        }}
      />
      <Button size="sm" variant="secondary" icon={<FileUp className="size-3.5" />} loading={busy} onClick={() => input.current?.click()}>
        Upload files
      </Button>
    </>
  );

  return (
    <SectionCard
      title="Assets"
      icon={<Paperclip className="size-4" />}
      description={
        <>
          Files the bot fills into upload fields: add an <b className="font-medium text-zinc-300">Upload file</b> step, choose <i>Bot asset</i>, and enter the file name. Up to{' '}
          {formatBytes(RPA_LIMITS.maxAssetBytes)} each.
        </>
      }
      actions={canEdit ? picker : undefined}
      bodyClassName="p-0"
    >
      <div
        onDragOver={(e) => {
          if (!canEdit) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          if (!canEdit) return;
          e.preventDefault();
          setDragging(false);
          void upload(Array.from(e.dataTransfer.files));
        }}
        className={dragging ? 'rounded-b-xl ring-2 ring-accent-500/60 ring-inset' : undefined}
      >
        <QueryState query={assets}>
          {(list) =>
            list.length === 0 ? (
              <EmptyState
                compact
                icon={<Paperclip />}
                title="No assets"
                description={canEdit ? 'Drop files here, or upload them. A file with the same name replaces the old one.' : 'This bot has no files to upload.'}
              />
            ) : (
              <Table>
                <THead>
                  <TH>Name</TH>
                  <TH>Type</TH>
                  <TH className="text-right">Size</TH>
                  <TH>Uploaded</TH>
                  <TH className="w-24" />
                </THead>
                <tbody>
                  {list.map((f) => (
                    <TR key={f.id}>
                      <TD>
                        <span className="inline-flex items-center gap-1.5 font-mono text-[12.5px] text-zinc-100">
                          {f.name}
                          <CopyButton text={f.name} label="Copy the name" size="xs" />
                        </span>
                      </TD>
                      <TD className="text-xs text-zinc-400">{f.mime}</TD>
                      <TD className="text-right text-xs text-zinc-300 tabular-nums">{formatBytes(f.size)}</TD>
                      <TD className="text-xs text-zinc-400">
                        <RelativeTime value={f.createdAt} />
                      </TD>
                      <TD>
                        <div className="flex justify-end gap-1">
                          <a href={fileUrl(f.id)} download={f.name} className="inline-flex size-7 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100" title="Download">
                            <Download className="size-3.5" />
                          </a>
                          {canEdit && (
                            <IconButton label="Delete" onClick={() => void remove(f)}>
                              <Trash2 className="size-3.5" />
                            </IconButton>
                          )}
                        </div>
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )
          }
        </QueryState>
      </div>
    </SectionCard>
  );
}
