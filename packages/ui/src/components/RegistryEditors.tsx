import { FolderOpen, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { parseHttpUrl } from '../../../server/src/httpUrl.js';
import { AspectField, EditorForm, EngineField, IdentityFields, LoraEditor, WorkflowField } from './registryFields';
import { Field, Thumb } from './ui';
import { ColabOptions, RuntimeFields } from './ColabFields';
import { StudioSelect } from './StudioSelect';
import { errorText, objectOf } from '../lib/client';
import type { Backend, Engine, StudioRegistry, Style, TemplateWorkflow } from '../lib/contracts';
import { defaultAspect } from '../lib/order';
import type { ThumbnailQueue } from '../lib/thumbnails';

interface EditorProps<Record> {
  value: Record;
  change: (value: Record) => void;
  locked: boolean;
}
type FormProps = Omit<Parameters<typeof EditorForm>[0], 'children'>;

export function StyleFields({ value, change, locked, registry, queue, pickCover }: EditorProps<Style> & {
  registry: StudioRegistry; queue: ThumbnailQueue; pickCover: () => void;
}) {
  const patch = (fields: Partial<Style>) => change({ ...value, ...fields });
  const engine = registry.engines.find(({ id }) => id === value.engine_id);
  return <>
    <IdentityFields id={value.id} name={value.name} locked={locked} onChange={patch} />
    <div className="two-fields">
      <EngineField engines={registry.engines} value={value.engine_id} onChange={(id) => {
        const workflow = registry.workflows.find(({ engine_id }) => engine_id === id);
        patch({ engine_id: id, workflow_id: workflow?.id ?? '',
          default_aspect: defaultAspect(workflow, registry.engines.find((item) => item.id === id)?.aspect_resolutions) });
      }} />
      <WorkflowField registry={registry} engineId={value.engine_id} value={value.workflow_id}
        onChange={(workflow_id) => patch({ workflow_id })} />
    </div>
    <div className="two-fields">
      <AspectField engine={engine} value={value.default_aspect} onChange={(default_aspect) => patch({ default_aspect })} />
      <Field label="标签（逗号分隔）"><TagInput value={value.tags} onChange={(tags) => patch({ tags })} /></Field>
    </div>
    <label className="check"><input type="checkbox" checked={value.enable_trigger}
      onChange={(event) => patch({ enable_trigger: event.target.checked })} />启用工作流触发词</label>
    <div className="cover-fields">
      <Thumb queue={queue} path={value.cover_image} width={160} />
      <div className="fields">
        <Field label="封面图片路径"><input maxLength={1024} value={value.cover_image ?? ''} placeholder="图片的本地绝对路径"
          onChange={(event) => patch({ cover_image: event.target.value || null })} /></Field>
        <button className="button" type="button" onClick={pickCover}><FolderOpen size={16} />从最近作品选择封面</button>
      </div>
    </div>
    <Field label="提示词风格指引"><textarea rows={5} maxLength={16_000} value={value.prompt_guide}
      onChange={(event) => patch({ prompt_guide: event.target.value })} /></Field>
    <label className="check"><input type="checkbox" checked={Array.isArray(value.override_loras)}
      onChange={(event) => patch({ override_loras: event.target.checked ? [] : null })} />覆盖工作流 LoRA</label>
    {value.override_loras && <LoraEditor entries={value.override_loras} onChange={(override_loras) => patch({ override_loras })} />}
  </>;
}

function TagInput({ value, onChange }: { value: string[]; onChange: (value: string[]) => void }) {
  const [text, setText] = useState(value.join(', '));
  return <input value={text} onChange={(event) => {
    setText(event.target.value);
    onChange([...new Set(event.target.value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))]);
  }} />;
}

const samplingDefaults = { stage1_steps: 12, stage2_steps: 8, start_at_step: 4, cfg: 1, sampler: 'euler', scheduler: 'simple' };
export function TemplateFields({ value, change, locked, registry }: EditorProps<TemplateWorkflow> & { registry: StudioRegistry }) {
  const patch = (fields: Partial<TemplateWorkflow>) => change({ ...value, ...fields });
  const engine = registry.engines.find(({ id }) => id === value.engine_id);
  const sampling = value.sampling ?? {
    stage1_steps: value.stage1?.steps ?? samplingDefaults.stage1_steps, stage2_steps: value.stage2?.steps ?? samplingDefaults.stage2_steps,
    start_at_step: value.stage2?.start_at_step ?? samplingDefaults.start_at_step,
    cfg: value.stage1?.cfg ?? samplingDefaults.cfg, sampler: value.stage1?.sampler_name ?? samplingDefaults.sampler,
    scheduler: value.stage1?.scheduler ?? samplingDefaults.scheduler,
  };
  function setSampling<Key extends keyof NonNullable<TemplateWorkflow['sampling']>>(key: Key, nextValue: typeof sampling[Key]) {
    const next = { ...sampling, [key]: nextValue };
    const changes: Partial<TemplateWorkflow> = { sampling: next };
    // Imported legacy presets have independent stage settings as well as a sampling summary.
    if (value.stage1) {
      const { stage1 } = value;
      changes.stage1 = { ...stage1, steps: next.stage1_steps, cfg: key === 'cfg' ? next.cfg : stage1.cfg,
        sampler_name: key === 'sampler' ? next.sampler : stage1.sampler_name, scheduler: key === 'scheduler' ? next.scheduler : stage1.scheduler };
    }
    if (value.stage2) {
      changes.stage2 = { ...value.stage2, steps: next.stage2_steps, start_at_step: next.start_at_step };
    }
    patch(changes);
  }
  return <>
    <IdentityFields id={value.id} name={value.name} locked={locked} onChange={patch} />
    <div className="two-fields">
      <EngineField engines={registry.engines} value={value.engine_id} onChange={(engine_id) => patch({ engine_id })} />
      <Field label="预设键"><input required maxLength={128} value={value.preset_key}
        onChange={(event) => patch({ preset_key: event.target.value })} /></Field>
    </div>
    {value.default_aspect !== undefined && <AspectField engine={engine} value={value.default_aspect}
      onChange={(default_aspect) => patch({ default_aspect })} />}
    <label className="check"><input type="checkbox" checked={value.default_aspect !== undefined}
      onChange={(event) => patch({ default_aspect: event.target.checked ? defaultAspect(undefined, engine?.aspect_resolutions) : undefined })} />指定默认画幅</label>
    <label className="check"><input type="checkbox" checked={value.enable_trigger ?? false}
      onChange={(event) => patch({ enable_trigger: event.target.checked })} />启用触发词</label>
    <Field label="触发词前缀"><textarea rows={2} maxLength={4096} value={value.trigger_prefix ?? ''}
      onChange={(event) => patch({ trigger_prefix: event.target.value })} /></Field>
    <div className="inset fields">
      <label className="check"><input type="checkbox" checked={Boolean(value.sampling)}
        onChange={(event) => patch({ sampling: event.target.checked ? sampling : undefined })} />配置采样参数</label>
      {value.sampling && <div className="two-fields">
        {([
          ['stage1_steps', '第一阶段步数', 1], ['stage2_steps', '第二阶段步数', 1],
          ['start_at_step', '第二阶段起始步', 0], ['cfg', 'CFG', undefined],
        ] as const).map(([key, title, min]) => <Field key={key} label={title}>
          <input required type="number" min={min} step={min === undefined ? 'any' : '1'} value={sampling[key]}
            onChange={(event) => setSampling(key, event.target.valueAsNumber)} />
        </Field>)}
        {([['sampler', '采样器'], ['scheduler', '调度器']] as const).map(([key, title]) => <Field key={key} label={title}>
          <input required maxLength={128} value={sampling[key]} onChange={(event) => setSampling(key, event.target.value)} />
        </Field>)}
      </div>}
    </div>
    <LoraEditor entries={value.loras ?? []} onChange={(loras) => patch({ loras })} />
  </>;
}

const modelFields = [
  ['unet', 'UNet'], ['clip', 'CLIP'], ['clip_type', 'CLIP 类型'], ['vae', 'VAE'], ['hf_repo', 'Hugging Face 仓库'],
] as const;

export function EngineEditor({ engine, locked, save, form }: {
  engine: Engine; locked: boolean; save: (engine: Engine) => void; form: Omit<FormProps, 'onSubmit'>;
}) {
  const [value, setValue] = useState(engine);
  const [rows, setRows] = useState(() => Object.entries(engine.aspect_resolutions).map(([aspect, [width, height]]) => ({ aspect, width, height })));
  const [otherModels, setOtherModels] = useState(() => {
    const fields = Object.fromEntries(Object.entries(engine.core_models).filter(([key]) => !modelFields.some(([known]) => key === known)));
    return JSON.stringify(fields, null, 2);
  });
  const [parseError, setParseError] = useState('');
  const patch = (fields: Partial<Engine>) => setValue({ ...value, ...fields });

  function submit() {
    try {
      const extra = objectOf(JSON.parse(otherModels || '{}'));
      if (!extra || modelFields.some(([key]) => Object.hasOwn(extra, key))) throw new Error('其他模型字段需填写 JSON 对象，且字段名须与上方各字段不同。');
      if (new Set(rows.map(({ aspect }) => aspect)).size !== rows.length) throw new Error('每个画幅只能配置一次。');
      setParseError('');
      const core_models: Engine['core_models'] = z.record(z.string(), z.json()).parse(extra);
      for (const [key] of modelFields) {
        const model = value.core_models[key];
        if (model !== undefined) core_models[key] = model;
      }
      save({ ...value, core_models, aspect_resolutions: Object.fromEntries(
        rows.map(({ aspect, width, height }) => [aspect, [width, height]]),
      ) });
    } catch (error) {
      setParseError(errorText(error));
    }
  }

  function updateModel(key: typeof modelFields[number][0], model: string) {
    const core_models = { ...value.core_models };
    if (model) core_models[key] = model;
    else delete core_models[key];
    patch({ core_models });
  }

  return <EditorForm {...form} error={parseError || form.error} onSubmit={submit}>
    <IdentityFields id={value.id} name={value.name} locked={locked} onChange={patch} />
    <Field label="模型系列"><input required maxLength={128} value={value.family}
      onChange={(event) => patch({ family: event.target.value })} /></Field>
    <div className="two-fields">
      {modelFields.map(([key, title]) => <Field key={key} label={title}><input value={value.core_models[key] ?? ''}
        onChange={(event) => updateModel(key, event.target.value)} /></Field>)}
    </div>
    <Field label="其他模型字段（JSON，可填 hf_files）"><textarea className="code-input" rows={4} value={otherModels}
      onChange={(event) => setOtherModels(event.target.value)} /></Field>
    <div className="fields">
      <span className="field-label">画幅与分辨率</span>
      {rows.map(({ aspect, width, height }, index) => <div className="resolution-row" key={index}>
        <Field label="画幅"><input required pattern="[1-9][0-9]*:[1-9][0-9]*" value={aspect}
          onChange={(event) => updateRow(index, { aspect: event.target.value })} /></Field>
        <Field label="宽"><input required type="number" min={1} step={1} value={Number.isNaN(width) ? '' : width}
          onChange={(event) => updateRow(index, { width: event.target.valueAsNumber })} /></Field>
        <Field label="高"><input required type="number" min={1} step={1} value={Number.isNaN(height) ? '' : height}
          onChange={(event) => updateRow(index, { height: event.target.valueAsNumber })} /></Field>
        <button type="button" className="button icon-button" aria-label={`移除画幅 ${aspect}`}
          onClick={() => setRows(rows.filter((_, i) => i !== index))}><Trash2 size={16} /></button>
      </div>)}
      <button type="button" className="button" onClick={() => setRows([...rows, { aspect: '', width: 1024, height: 1024 }])}>
        <Plus size={15} />添加画幅</button>
    </div>
    <div className="inset fields">
      <label className="check"><input type="checkbox" checked={Boolean(value.default_upscale)}
        onChange={(event) => patch({ default_upscale: event.target.checked ? { enabled: true, method: 'lanczos', scale_by: 2 } : undefined })} />配置默认放大</label>
      {value.default_upscale && <>
        <label className="check"><input type="checkbox" checked={value.default_upscale.enabled}
          onChange={(event) => patch({ default_upscale: { ...value.default_upscale!, enabled: event.target.checked } })} />默认启用</label>
        <div className="two-fields">
          <Field label="放大方法"><input required value={value.default_upscale.method}
            onChange={(event) => patch({ default_upscale: { ...value.default_upscale!, method: event.target.value } })} /></Field>
          <Field label="放大倍率"><input required type="number" step="any" min="0.000001"
            value={Number.isNaN(value.default_upscale.scale_by) ? '' : value.default_upscale.scale_by}
            onChange={(event) => patch({ default_upscale: { ...value.default_upscale!, scale_by: event.target.valueAsNumber } })} /></Field>
        </div>
      </>}
    </div>
  </EditorForm>;

  function updateRow(index: number, updates: Partial<(typeof rows)[number]>) {
    setRows(rows.map((row, i) => i === index ? { ...row, ...updates } : row));
  }
}

export const backendLabels: Record<Backend['type'], string> = {
  colab_direct: 'Colab 一键直连',
  colab_drive: 'Colab + Drive', http_comfy: 'HTTP ComfyUI', cloud_api: 'Cloud API', manual: '手动执行',
};

export function switchBackendType(value: Backend, type: Backend['type']): Backend {
  if (type === value.type) return value;
  const { id, name, enabled, notes, launch_url } = value;
  const common = { id, name, enabled, notes, launch_url };
  switch (type) {
    case 'colab_direct': return { ...common, type, accelerator: 'L4', high_mem: false, launch_profile: 'krea2',
      model_source: 'drive_first', drive_models_root: '/content/drive/MyDrive/Krea2-Studio/models',
      transport: 'ws_tunnel', idle_shutdown_minutes: 30 };
    case 'colab_drive': return { ...common, type, drive_models_root: '' };
    case 'http_comfy': return { ...common, type, base_url: value.type === 'cloud_api' ? value.base_url ?? '' : '' };
    case 'cloud_api': return { ...common, type, base_url: value.type === 'http_comfy' ? value.base_url : undefined };
    case 'manual': return { ...common, type };
  }
}

export function BackendFields({ value, change, locked, active }: EditorProps<Backend> & { active: boolean }) {
  const patch = (fields: Partial<Backend>) => change({ ...value, ...fields } as Backend);
  function changeUrl(key: 'base_url' | 'launch_url', input: HTMLInputElement) {
    input.setCustomValidity(!input.value || parseHttpUrl(input.value) ? '' : '请输入无凭据的 HTTP 或 HTTPS 地址。');
    patch({ [key]: input.value || undefined });
  }
  return <>
    <IdentityFields id={value.id} name={value.name} locked={locked} onChange={patch} />
    <Field as="div" label="后端类型"><StudioSelect value={value.type}
      options={Object.entries(backendLabels).map(([key, title]) => ({ value: key, label: title }))}
      onChange={(next) => change(switchBackendType(value, next as Backend['type']))} /></Field>
    {value.type === 'colab_direct' && <>
      <ColabOptions field="accelerator" value={value} patch={patch} />
      <ColabOptions field="launch_profile" value={value} patch={patch} />
      <ColabOptions field="model_source" value={value} patch={patch} />
      <ColabOptions field="transport" value={value} patch={patch} />
      <RuntimeFields value={value} patch={patch} />
    </>}
    {(value.type === 'colab_drive' || value.type === 'colab_direct') && <Field label="Drive 模型根目录"><input required maxLength={1024} value={value.drive_models_root}
      onChange={(event) => patch({ drive_models_root: event.target.value })} /></Field>}
    {(value.type === 'http_comfy' || value.type === 'cloud_api') && <Field label="服务地址"><input type="url"
      required={value.type === 'http_comfy'} maxLength={1024} value={value.base_url ?? ''}
      placeholder={value.type === 'http_comfy' ? '填入 ComfyUI 服务根地址（保留 /comfy/ 等反代子路径）' : undefined}
      title={value.type === 'http_comfy' ? 'ComfyUI 服务根目录，反代子路径（如 /comfy/）会被保留。' : undefined}
      onChange={(event) => changeUrl('base_url', event.currentTarget)} /></Field>}
    <Field label="启动页链接（可选）"><input type="url" maxLength={1024} value={value.launch_url ?? ''}
      placeholder="https://colab.research.google.com/drive/..."
      onChange={(event) => changeUrl('launch_url', event.currentTarget)} /></Field>
    <Field label="备注"><textarea rows={3} maxLength={4096} value={value.notes ?? ''} onChange={(event) => patch({ notes: event.target.value })} /></Field>
    <label className="check"><input type="checkbox" disabled={active} checked={value.enabled}
      onChange={(event) => patch({ enabled: event.target.checked })} />启用后端</label>
    {active && <p className="notice warning">这是当前执行后端。停用或删除前，请先切换到其他已启用的后端。</p>}
  </>;
}
