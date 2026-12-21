import type { DirectBackend } from './protocol.js';

const krea = [
  ['Comfy-Org/Krea-2', 'diffusion_models/krea2_turbo_int8_convrot.safetensors', 'diffusion_models/Krea-2/krea2_turbo_int8_convrot.safetensors', 13492686496],
  ['Comfy-Org/Krea-2', 'text_encoders/qwen3vl_4b_fp8_scaled.safetensors', 'text_encoders/Krea-2/qwen3vl_4b_fp8_scaled.safetensors', 5242467968],
  ['Comfy-Org/Krea-2', 'vae/qwen_image_vae.safetensors', 'vae/Qwen/qwen_image_vae.safetensors', 253806246],
];

export function modelSource(config: DirectBackend) {
  const root = config.drive_models_root;
  if (config.model_source === 'drive_first') return `from google.colab import drive
drive.mount('/content/drive')
models = Path(${JSON.stringify(root)})`;
  const local = `models = Path('/content/studio_models')`;
  if (config.model_source === 'hf_direct') return local;
  const relative = root.replace(/^\/content\/drive\/MyDrive\//, '');
  return `${local}
import base64, configparser, tempfile
if not shutil.which('rclone'):
    run(['apt-get', 'update', '-qq'])
    run(['apt-get', 'install', '-y', 'rclone'])
def studio_sync():
    with tempfile.NamedTemporaryFile(dir='/dev/shm', delete=False) as conf:
        name = conf.name
        try:
            conf.write(base64.b64decode(input(), validate=True))
            conf.close()
            settings = configparser.RawConfigParser()
            settings.read(name)
            remote = next(section for section in settings.sections() if settings[section].get('type') == 'drive')
            run(['rclone', 'copy', '--config', name, '--', remote + ':' + ${JSON.stringify(relative)}, str(models)], quiet=True)
        finally:
            os.unlink(name)
studio_sync()`;
}

const processTools = `import os, sys, time, json, signal, subprocess, urllib.request
from pathlib import Path
def studio_stop(name):
    record = Path('/content/.studio-' + name)
    if record.exists():
        pid, born = json.loads(record.read_text())
        def alive():
            try:
                fields = Path(f'/proc/{pid}/stat').read_text().split()
                return fields[21] == born and fields[2] != 'Z'
            except FileNotFoundError:
                return False
        if alive():
            os.kill(pid, signal.SIGTERM)
            for _ in range(100):
                if not alive(): break
                time.sleep(.1)
            if alive(): os.kill(pid, signal.SIGKILL)
        record.unlink(missing_ok=True)
def studio_spawn(name, args, **kwargs):
    proc = subprocess.Popen(args, start_new_session=True, **kwargs)
    born = Path(f'/proc/{proc.pid}/stat').read_text().split()[21]
    Path('/content/.studio-' + name).write_text(json.dumps([proc.pid, born]))
    return proc`;

export function watchdog(minutes: number, launchId = '') {
  if (!minutes) return '';
  const script = `${processTools}
last_activity = time.monotonic()
while True:
    time.sleep(15)
    try:
        with urllib.request.urlopen('http://127.0.0.1:8188/queue', timeout=5) as response:
            queue = json.load(response)
        if queue['queue_running'] or queue['queue_pending']:
            last_activity = time.monotonic()
    except Exception:
        pass
    if time.monotonic() - last_activity >= ${minutes * 60}:
        for service in ('comfy', 'tunnel'):
            try:
                studio_stop(service)
            except Exception:
                pass
        print(${JSON.stringify('STUDIO_IDLE_SHUTDOWN' + launchId)}, flush=True)
        try:
            from google.colab import runtime
            runtime.unassign()
        except Exception:
            pass
        break`;
  return `with open('/content/.studio-idle.log', 'w') as idle_log:
    studio_spawn('watch', [sys.executable, '-c', ${JSON.stringify(script)}], stdout=idle_log, stderr=subprocess.DEVNULL)
Path('/content/.studio-watch-id').write_text(${JSON.stringify(launchId)})`;
}

export const readWatchdog = `${processTools}
watch_id = Path('/content/.studio-watch-id')
try:
    pid, born = json.loads(Path('/content/.studio-watch').read_text())
    fields = Path(f'/proc/{pid}/stat').read_text().split()
    if fields[21] == born and fields[2] != 'Z': print(watch_id.read_text().strip())
except FileNotFoundError:
    pass`;

export function resumeWatchdog(minutes: number, launchId: string) {
  return `${processTools}\nstudio_stop('watch')\n${watchdog(minutes, launchId)}`;
}

export const stopTunnel = `${processTools}\nstudio_stop('tunnel')`;
export const stopComfy = `${processTools}\nstudio_stop('watch')\nstudio_stop('comfy')`;
export const startTunnel = `${stopTunnel}
import re
binary = Path('/content/cloudflared')
if not binary.exists():
    subprocess.run(['curl','-fsSL','-o',str(binary)+'.part','https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64'],check=True)
    Path(str(binary)+'.part').replace(binary)
    binary.chmod(0o700)
log = Path('/content/.studio-cloudflared.log')
with log.open('w') as output:
    tunnel = studio_spawn('tunnel', [str(binary),'tunnel','--protocol','http2','--no-autoupdate','--url','http://127.0.0.1:8188'], stdout=output, stderr=subprocess.STDOUT)
for _ in range(80):
    found = re.search(r'https://[a-z0-9-]+\.trycloudflare\.com', log.read_text())
    if found:
        print(found.group())
        break
    time.sleep(.5)
else:
    studio_stop('tunnel')
    raise RuntimeError('Tunnel failed')`;

export function launch(config: DirectBackend, launchId = '') {
  return `${stopComfy}
print('STUDIO_STAGE: start_comfyui', flush=True)
args = [sys.executable, 'main.py', '--listen', '127.0.0.1', '--port', '8188',
        '--disable-auto-launch', '--disable-all-custom-nodes', '--disable-partner-nodes',
        '--extra-model-paths-config', '/content/extra_model_paths.yaml'${config.accelerator === 'NONE' ? ", '--cpu'" : ", '--fast', 'fp8_matrix_mult', 'cublas_ops'"}]
comfy_log = Path('/content/.studio-comfy.log')
with comfy_log.open('w') as log:
    comfy = studio_spawn('comfy', args, cwd='/content/ComfyUI', stdout=log, stderr=subprocess.STDOUT)
for _ in range(240):
    if comfy.poll() is not None:
        tail = comfy_log.read_text(encoding='utf-8', errors='replace')[-400:].strip()
        raise RuntimeError(f"ComfyUI exited ({comfy.returncode}): {tail}")
    try:
        with urllib.request.urlopen('http://127.0.0.1:8188/system_stats', timeout=3) as response:
            json.load(response)
        break
    except Exception: time.sleep(1)
else:
    studio_stop('comfy')
    tail = comfy_log.read_text(encoding='utf-8', errors='replace')[-400:].strip()
    raise RuntimeError(f"ComfyUI timeout: {tail}")
${watchdog(config.idle_shutdown_minutes, launchId)}
print('STUDIO_READY')`;
}

export function bootstrap(config: DirectBackend, launchId = '') {
  return `${processTools}
import shutil
def run(args, quiet=False):
    res = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace')
    if res.returncode != 0:
        raise RuntimeError(f"{args[0]} exited {res.returncode}" + ("" if quiet else f": {res.stdout[-400:].strip()}"))
print('STUDIO_STAGE: model_source', flush=True)
${modelSource(config)}
print('STUDIO_STAGE: comfyui_repo', flush=True)
root = Path('/content/ComfyUI')
if not (root / '.git').is_dir():
    if root.exists(): shutil.rmtree(root)
    run(['git','clone','--depth','1','https://github.com/Comfy-Org/ComfyUI.git',str(root)])
print('STUDIO_STAGE: pip_install', flush=True)
run([sys.executable,'-m','pip','install','-r',str(root/'requirements.txt'),'comfy-kitchen'])
paths = {'base_path':str(models)}
for folder in ['diffusion_models','text_encoders','vae','loras']:
    (models/folder).mkdir(parents=True,exist_ok=True)
    paths[folder] = folder
Path('/content/extra_model_paths.yaml').write_text(json.dumps({'studio':paths}))
for repo, remote, relative, expected in ${JSON.stringify(krea)}:
    target = models/relative
    if target.exists() and target.stat().st_size == expected: continue
    print(f'STUDIO_STAGE: download {relative}', flush=True)
    target.parent.mkdir(parents=True,exist_ok=True)
    part = Path(str(target)+'.part')
    if part.exists() and part.stat().st_size > expected: part.unlink()
    run(['curl','-fLsS','--retry','3','--continue-at','-','--output',str(part),f'https://huggingface.co/{repo}/resolve/main/{remote}'])
    if part.stat().st_size != expected:
        part.unlink()
        raise RuntimeError('Model size mismatch')
    part.replace(target)
${launch(config, launchId)}`;
}
