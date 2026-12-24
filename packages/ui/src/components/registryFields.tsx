import { Plus, Trash2 } from 'lucide-react';
import type { FormEvent, ReactNode } from 'react';
import { ErrorNotice, Field } from './ui';
import { StudioSelect } from './StudioSelect';
import type { Engine, Lora, StudioRegistry } from '../lib/contracts';

export const newLora = (): Lora => ({ name: '', strength_model: 0.8, strength_clip: 0.8 });

export function LoraEditor({ entries, onChange }: { entries: Lora[]; onChange: (entries: Lora[]) => void }) {
  function update(index: number, patch: Partial<Lora>) {
    onChange(entries.map((entry, i) => i === index ? { ...entry, ...patch } : entry));
  }
  return <div className="lora-editor">
    {entries.map((entry, index) => <div className="inset" key={index}>
      <div className="editor-line">
        <Field label="LoRA 路径"><input required maxLength={1024} value={entry.name} onChange={(event) => update(index, { name: event.target.value })}
          placeholder="相对路径或文件名" /></Field>
        <button type="button" className="button icon-button" aria-label={`移除 LoRA ${index + 1}`}
          onClick={() => onChange(entries.filter((_, i) => i !== index))}><Trash2 size={16} /></button>
      </div>
      <div className="two-fields">
        {(['strength_model', 'strength_clip'] as const).map((key) => <Field key={key}
          label={`${key === 'strength_model' ? '模型' : 'CLIP'} · ${entry[key].toFixed(2)}`}>
          <input type="range" min={Math.min(-2, entry[key])} max={Math.max(2, entry[key])} step="0.01" value={entry[key]}
            onChange={(event) => update(index, { [key]: Number(event.target.value) })} />
        </Field>)}
      </div>
    </div>)}
    <button className="button" type="button" onClick={() => onChange([...entries, newLora()])}><Plus size={15} />添加 LoRA</button>
  </div>;
}

export function IdentityFields({ id, name, locked, onChange }: {
  id: string; name: string; locked?: boolean; onChange: (patch: { id: string } | { name: string }) => void;
}) {
  return <div className="two-fields">
    <Field label="名称"><input required maxLength={256} value={name} onChange={(event) => onChange({ name: event.target.value })} /></Field>
    <Field label="ID"><input required readOnly={locked} pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*" maxLength={128} value={id}
      onChange={(event) => onChange({ id: event.target.value })} /></Field>
  </div>;
}

export function EngineField({ engines, value, onChange }: { engines: Engine[]; value: string; onChange: (id: string) => void }) {
  return <Field as="div" label="底模引擎"><StudioSelect required value={value} placeholder="选择引擎"
    options={[{ value: '', label: '选择引擎', disabled: true }, ...engines.map(({ id, name }) => ({ value: id, label: name }))]}
    onChange={onChange} /></Field>;
}

export function WorkflowField({ registry, engineId, value, onChange }: {
  registry: StudioRegistry; engineId: string; value: string; onChange: (id: string) => void;
}) {
  return <Field as="div" label="工作流"><StudioSelect required value={value} placeholder="选择工作流"
    options={[
      { value: '', label: '选择工作流', disabled: true },
      ...registry.workflows.filter(({ engine_id }) => engine_id === engineId).map(({ id, name }) => ({ value: id, label: name })),
    ]}
    onChange={onChange} /></Field>;
}

export function AspectField({ engine, value, onChange }: { engine?: Engine; value: string; onChange: (aspect: string) => void }) {
  return <Field label="默认画幅"><input required value={value} maxLength={32} pattern="[1-9][0-9]*:[1-9][0-9]*"
    list="studio-aspect-options" placeholder="4:5" onChange={(event) => onChange(event.target.value)} />
    <datalist id="studio-aspect-options">{Object.keys(engine?.aspect_resolutions ?? {}).map((aspect) => <option key={aspect} value={aspect} />)}</datalist>
  </Field>;
}

export function EditorForm({ children, busy, error, onSubmit, onCancel, saveLabel = '保存' }: {
  children: ReactNode; busy: boolean; error?: string; onSubmit: () => void; onCancel: () => void; saveLabel?: string;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy) onSubmit();
  }
  return <form className="editor-form" onSubmit={submit}>
    <fieldset className="fields" disabled={busy}>{children}</fieldset>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <div className="button-row editor-actions">
      <button type="button" className="button" disabled={busy} onClick={onCancel}>取消</button>
      <button className="button primary" disabled={busy}>{busy ? '正在保存…' : saveLabel}</button>
    </div>
  </form>;
}
