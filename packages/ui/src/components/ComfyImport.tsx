import { FileJson, ScanLine } from 'lucide-react';
import { useRef, useState } from 'react';
import { EditorForm, EngineField, IdentityFields } from './registryFields';
import { Dialog, ErrorNotice, Field } from './ui';
import { StudioSelect } from './StudioSelect';
import { errorText } from '../lib/client';
import type { StudioClient } from '../lib/client';
import type { ComfyInspection, ComfyWorkflow, NodeMapping, StudioRegistry, StudioTools } from '../lib/contracts';

type ImportArgs = StudioTools['studio_import_comfy_api'][0];

export function ComfyImport({ call, registry, existing, allowEditId, onSave, onClose, closing }: {
  call: StudioClient; registry: StudioRegistry; existing?: ComfyWorkflow; allowEditId?: boolean; onSave: (value: ImportArgs) => Promise<void>; onClose: () => void; closing?: boolean;
}) {
  const [raw, setRaw] = useState(() => existing ? JSON.stringify(existing.raw_api_json, null, 2) : '');
  const [id, setId] = useState(existing?.id ?? '');
  const [name, setName] = useState(existing?.name ?? '');
  const [engineId, setEngineId] = useState(existing?.engine_id ?? registry.engines[0]?.id ?? '');
  const [mapping, setMapping] = useState<Partial<NodeMapping>>(existing?.node_mapping ?? {});
  const [inspection, setInspection] = useState<ComfyInspection>();
  const [overwrite, setOverwrite] = useState(false);
  const [reading, setReading] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const keepMapping = useRef(Boolean(existing));
  const conflict = registry.workflows.some((item) => item.id === id);
  const busy = reading || inspecting || saving;

  function replaceRaw(text: string) {
    setRaw(text);
    setInspection(undefined);
    setMapping({});
    setError('');
    keepMapping.current = false;
  }

  async function readFile(selected: File | undefined) {
    if (!selected) return;
    setReading(true);
    try {
      if (selected.size > 1024 * 1024) throw new Error('请选择小于 1 MiB 的 API JSON。');
      replaceRaw(await selected.text());
      if (!existing && !name) setName(selected.name.replace(/\.json$/i, ''));
    } catch (error) {
      setError(errorText(error));
    } finally {
      if (file.current) file.current.value = '';
      setReading(false);
    }
  }

  async function inspect() {
    setError('');
    setInspecting(true);
    try {
      if (new TextEncoder().encode(raw).byteLength > 1024 * 1024) throw new Error('API JSON 超出 1 MiB，请精简工作流后重试。');
      const result = await call('studio_inspect_comfy_api', { raw_api_json: raw });
      setInspection(result);
      setMapping(keepMapping.current ? { ...result.suggested_mapping, ...existing?.node_mapping } : result.suggested_mapping);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setInspecting(false);
    }
  }

  async function save() {
    if (!inspection || !mapping.prompt_node_id || !mapping.prompt_field || (conflict && !overwrite)) {
      setError(conflict && !overwrite ? '此 ID 已存在。请选择覆盖或填写新 ID。' : '请解析 API JSON 并选择正向提示词节点和字段。');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave({ id, name, engine_id: engineId, mode: 'comfy_api', overwrite, raw_api_json: raw,
        node_mapping: { ...mapping, prompt_node_id: mapping.prompt_node_id, prompt_field: mapping.prompt_field } });
    } catch (error) {
      setError(errorText(error));
      setSaving(false);
    }
  }

  return <Dialog title={existing ? '检查与编辑 ComfyUI 工作流' : '导入 ComfyUI workflow_api.json'} closing={closing} onClose={() => { if (!busy) onClose(); }}>
    <EditorForm busy={busy} error={error} onCancel={onClose} onSubmit={() => void save()} saveLabel={existing ? '保存映射' : '导入工作流'}>
      <IdentityFields id={id} name={name} locked={Boolean(existing) && !allowEditId} onChange={(patch) => {
        if ('name' in patch) setName(patch.name);
        else { setId(patch.id); setOverwrite(false); }
      }} />
      <EngineField engines={registry.engines} value={engineId} onChange={setEngineId} />
      <div className="button-row">
        <input ref={file} type="file" hidden accept=".json" onChange={(event) => void readFile(event.target.files?.[0])} />
        <button type="button" className="button" onClick={() => file.current?.click()}><FileJson size={16} />选择 JSON 文件</button>
        <button type="button" className="button" disabled={!raw.trim()} onClick={() => void inspect()}><ScanLine size={16} />解析节点</button>
      </div>
      <Field label="ComfyUI API JSON"><textarea className="code-input" rows={7} value={raw} onChange={(event) => replaceRaw(event.target.value)}
        placeholder="粘贴从 ComfyUI 导出的 API 格式 JSON" /></Field>
      {inspecting && <p className="status" role="status">正在解析节点…</p>}
      {inspection && <MappingFields inspection={inspection} value={mapping} change={setMapping} />}
      {conflict && <label className="check notice warning"><input type="checkbox" checked={overwrite}
        onChange={(event) => setOverwrite(event.target.checked)} />覆盖 ID 为 {id} 的现有工作流</label>}
    </EditorForm>
  </Dialog>;
}

type NodeKey = Exclude<keyof NodeMapping, 'prompt_field' | 'seed_field'>;
const mappingFields: { key: NodeKey; label: string; candidates: keyof ComfyInspection['candidates']; required?: boolean }[] = [
  { key: 'prompt_node_id', label: '正向提示词节点', candidates: 'prompt', required: true },
  { key: 'negative_prompt_node_id', label: '负向提示词节点', candidates: 'negative_prompt' },
  { key: 'width_node_id', label: '宽度节点', candidates: 'width' },
  { key: 'height_node_id', label: '高度节点', candidates: 'height' },
  { key: 'seed_node_id', label: '种子节点', candidates: 'seed' },
  { key: 'lora_chain_anchor_id', label: 'LoRA 链锚点', candidates: 'lora_chain_anchor' },
  { key: 'save_node_id', label: '保存图片节点', candidates: 'save' },
];

function MappingFields({ inspection, value, change }: {
  inspection: ComfyInspection; value: Partial<NodeMapping>; change: (mapping: Partial<NodeMapping>) => void;
}) {
  function fieldsFor(key: 'prompt' | 'seed', id: string | undefined) {
    const detected = inspection.candidates[key].filter(({ node_id }) => node_id === id).map(({ field }) => field);
    const node = inspection.nodes.find((node) => node.id === id);
    return [...new Set([...detected, ...(node?.input_fields ?? [])])];
  }

  return <div className="fields inset">
    <strong>节点映射</strong>
    {inspection.nodes.length > 0 && <details>
      <summary>查看检测到的 {inspection.nodes.length} 个节点</summary>
      <ul className="node-list">{inspection.nodes.map(({ id, title, class_type, input_fields }) =>
        <li key={id}><strong>#{id} · {title || class_type}</strong><small>{input_fields.join(' · ')}</small></li>)}</ul>
    </details>}
    <div className="two-fields">
      {mappingFields.map(({ key, label, required, candidates }) => {
        const preferred = new Set(inspection.candidates[candidates].map((node) => typeof node === 'string' ? node : node.node_id));
        const nodes = [...inspection.nodes].sort((a, b) => Number(preferred.has(b.id)) - Number(preferred.has(a.id)));
        return <div className="fields" key={key}>
          <Field as="div" label={label}><StudioSelect required={required} value={value[key] ?? ''}
            options={[
              { value: '', label: required ? '选择节点' : '不绑定' },
              ...nodes.map((node) => ({
                value: node.id,
                label: `#${node.id} · ${node.title || node.class_type}${preferred.has(node.id) ? '（检测到）' : ''}`,
              })),
            ]}
            onChange={(nextVal) => {
              const id = nextVal || undefined;
              const next = { ...value, [key]: id };
              if (key === 'prompt_node_id') next.prompt_field = fieldsFor('prompt', id)[0];
              if (key === 'seed_node_id') next.seed_field = fieldsFor('seed', id)[0];
              change(next);
            }} /></Field>
          {key === 'prompt_node_id' && value.prompt_node_id && <Field as="div" label="提示词字段"><StudioSelect required value={value.prompt_field ?? ''}
            options={[
              { value: '', label: '选择字段' },
              ...fieldsFor('prompt', value.prompt_node_id).map((field) => ({ value: field, label: field })),
            ]}
            onChange={(field) => change({ ...value, prompt_field: field })} /></Field>}
          {key === 'seed_node_id' && value.seed_node_id && <Field as="div" label="种子字段"><StudioSelect value={value.seed_field ?? ''}
            options={[
              { value: '', label: '由服务端识别（seed / noise_seed）' },
              ...fieldsFor('seed', value.seed_node_id).map((field) => ({ value: field, label: field })),
            ]}
            onChange={(field) => change({ ...value, seed_field: field || undefined })} /></Field>}
        </div>;
      })}
    </div>
    {!value.prompt_node_id && <ErrorNotice>未检测到正向提示词节点，请手动指定。</ErrorNotice>}
  </div>;
}
