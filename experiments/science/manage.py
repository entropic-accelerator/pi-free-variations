"""Experiment 003: pinned official task, fresh Harbor jobs, no custom grading."""
from __future__ import annotations
import argparse
import asyncio
import hashlib
import importlib.metadata
import json
import os
import random
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
CACHE = REPO / 'experiments/results/science-setup'
PINS = json.loads((HERE / 'pins.json').read_text())
TASK = CACHE / 'task'
ARMS = ('baseline', 'freehand', 'upstream')

def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()
def fingerprint(value): return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
def save(path, value):
    path.write_text(json.dumps(value, indent=2, default=str) + '\n'); path.chmod(0o600)
def command(args, **kwargs): return subprocess.run(args, check=True, text=True, **kwargs)

def download(url, target, expected):
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if target.is_symlink(): raise ValueError(f'Refusing symlink: {target}')
    if target.exists():
        if sha(target) != expected: raise ValueError(f'Changed cache file: {target}; archive it before preparing again')
        return
    temporary = target.with_suffix(target.suffix + '.part')
    try:
        with urllib.request.urlopen(url, timeout=120) as response, temporary.open('wb') as output:
            shutil.copyfileobj(response, output)
        if sha(temporary) != expected: raise ValueError(f'Checksum mismatch: {target.name}')
        temporary.chmod(0o600); temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)

def verify_task():
    expected = {f['path']: f['sha256'] for f in PINS['task']['files']}
    actual = {}
    for path in TASK.rglob('*'):
        if path.is_symlink(): raise ValueError('Task contains a symlink')
        if path.is_file(): actual[path.relative_to(TASK).as_posix()] = sha(path)
    if actual != expected: raise ValueError('Task files changed or missing; run prepare and do not edit the official task')
    return fingerprint(expected)

def versions():
    result = {name: importlib.metadata.version(name) for name in ('harbor', 'freehand-ai')}
    if result != {'harbor': PINS['harbor'], 'freehand-ai': PINS['freehand']}: raise ValueError('Pinned package versions do not match')
    return {**result, 'python': sys.version.split()[0], 'requirementsHash': sha(HERE / 'requirements.lock')}

def prepare():
    for file in PINS['task']['files']: download(file['url'], TASK / file['path'], file['sha256'])
    for arch, pin in PINS['node']['archives'].items(): download(pin['url'], CACHE / f'node-{arch}.tar.xz', pin['sha256'])
    from harbor.models.task.task import Task
    task = Task(TASK)
    if str(task.config.verifier.environment_mode) not in ('separate', 'VerifierEnvironmentMode.SEPARATE'):
        raise ValueError('Expected the official separate verifier')
    report = {'taskHash': verify_task(), 'versions': versions(), 'taskConfig': task.config.model_dump(mode='json'),
              'containerValidated': False, 'paidRequestsSent': False}
    save(CACHE / 'prepared.json', report)
    print(f'Prepared pinned task and Linux Node runtimes in {CACHE}.\nNext: doctor, then validate. No model requests sent.')

def docker_info():
    result = subprocess.run(['docker', 'info', '--format', '{{json .}}'], capture_output=True, text=True)
    if result.returncode: raise RuntimeError('Docker daemon is unavailable. Start OrbStack/Docker, then run doctor again.')
    raw = json.loads(result.stdout)
    info = {key: raw.get(key) for key in ('ServerVersion', 'OSType', 'Architecture', 'NCPU', 'MemTotal')}
    if info['OSType'] != 'linux': raise RuntimeError('This task requires Linux containers')
    if info['NCPU'] < 4 or info['MemTotal'] < 12 * 1024**3: raise RuntimeError('Allocate at least 4 CPUs and 12 GiB RAM to Docker (more for build/verifier overhead)')
    # Pinned Harbor detects the daemon platform. Do not promise an emulation override it ignores.
    arch = 'arm64' if info['Architecture'] in ('aarch64', 'arm64') else 'amd64' if info['Architecture'] in ('x86_64', 'amd64') else None
    if not arch: raise RuntimeError(f'Unsupported Docker architecture: {info["Architecture"]}')
    requested = os.environ.get('DOCKER_DEFAULT_PLATFORM') or f'linux/{arch}'
    if requested != f'linux/{arch}': raise RuntimeError('DOCKER_DEFAULT_PLATFORM must match the Docker daemon for pinned Harbor')
    info['platform'] = requested
    os.environ['DOCKER_DEFAULT_PLATFORM'] = requested
    return info

def model_info(model):
    script = "import{createHostModels}from './dist/providers.js';const m=createHostModels().getModel('openai',process.argv[1]);if(!m)throw Error('Unknown OpenAI model');console.log(JSON.stringify(m));"
    result = command(['node', '--input-type=module', '-e', script, model], cwd=REPO, capture_output=True)
    result = json.loads(result.stdout)
    if not result.get('reasoning'): raise ValueError('Choose a reasoning model for this high-effort experiment')
    return result

def pricing(model):
    def rates(cost): return {'input': cost['input']/1e6, 'cached_input': cost['cacheRead']/1e6,
                            'cache_write': cost['cacheWrite']/1e6, 'output': cost['output']/1e6}
    cost = model['cost']; result = rates(cost)
    tiers = cost.get('tiers') or []
    if len(tiers) > 1: raise ValueError('Upstream pricing override supports only one long-context tier')
    if tiers: result.update(long_above=tiers[0]['inputTokensAbove'], long=rates(tiers[0]))
    return result

def ordered_arms(repetitions, seed, arms=ARMS):
    if not 1 <= repetitions <= 100: raise ValueError('Repetitions must be 1–100')
    if not arms or len(set(arms)) != len(arms) or not set(arms) <= set(ARMS): raise ValueError('Choose unique known arms')
    order = list(arms); random.Random(seed).shuffle(order)
    return [{'arm': order[(i + repetition) % len(order)], 'repetition': repetition + 1}
            for repetition in range(repetitions) for i in range(len(order))]

def bundle(destination):
    files = [REPO/'package.json', REPO/'package-lock.json'] + sorted((REPO/'dist').rglob('*.js'))
    if len(files) < 3: raise ValueError('Build the TypeScript harness first')
    files.append(HERE/'container-probe.mjs')
    if not files[2:]: raise ValueError('Build the TypeScript harness first')
    hashes = {}
    with tarfile.open(destination, 'w') as archive:
        for path in files:
            if path.is_symlink(): raise ValueError('Harness bundle contains a symlink')
            relative = 'container-probe.mjs' if path == HERE/'container-probe.mjs' else path.relative_to(REPO).as_posix(); hashes[relative] = sha(path)
            entry = archive.gettarinfo(str(path), arcname=relative); entry.uid=entry.gid=0; entry.uname=entry.gname=''; entry.mtime=0; entry.mode=0o644
            with path.open('rb') as source: archive.addfile(entry, source)
    return {'sha256': sha(destination), 'files': hashes}

def provenance(directory):
    files = list((REPO/'src').rglob('*.ts')) + [REPO/'tsconfig.json', REPO/'tsconfig.build.json'] + [p for p in HERE.iterdir() if p.is_file()]
    hashes = {}
    for path in files:
        relative = path.relative_to(REPO); target = directory/'source'/relative
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700); shutil.copyfile(path, target); hashes[str(relative)] = sha(target)
    return {'files': hashes, 'hash': fingerprint(hashes)}

def job_config(directory, name, arm, model, platform, runtime=None):
    from harbor.models.job.config import JobConfig
    base = {'schema_version': 2, 'job_name': name, 'jobs_dir': str(directory/'jobs'), 'n_samples': 1,
            'n_concurrent_trials': 1, 'retry': {'max_retries': 0}, 'tasks': [{'path': str(TASK)}],
            'environment': {'type': 'docker', 'delete': True, 'cpu_enforcement_policy': 'limit', 'memory_enforcement_policy': 'limit'}}
    if arm in ('oracle', 'nop'):
        base['agents'] = [{'name': arm}]
    else:
        common = {'model_name': f'openai/{model["id"]}', 'skip_model_parsing': True,
                  'override_setup_timeout_sec': 1200, 'env': {'OPENAI_API_KEY': '${OPENAI_API_KEY}'}}
        if arm == 'upstream':
            agent = {**common, 'import_path': 'science_agent:UpstreamAgent', 'kwargs': {
                'reasoning_effort': 'high', 'workdir': '/app', 'max_turns': 1000,
                'max_output_tokens': model['maxTokens'], 'pricing_per_token': pricing(model)}}
        else:
            arch = 'arm64' if platform == 'linux/arm64' else 'x64'
            node_archive = CACHE/f'node-{arch}.tar.xz'
            if sha(node_archive) != PINS['node']['archives'][arch]['sha256']: raise ValueError('Node archive changed')
            agent = {**common, 'import_path': 'science_agent:PiAgent', 'kwargs': {
                'profile': arm, 'bundle': str(runtime), 'node_archive': str(node_archive), 'thinking': 'high',
                'max_turns': 1000, 'max_output_tokens': model['maxTokens'], 'deadline_seconds': 28800}}
        base['agents'] = [agent]
    return JobConfig.model_validate(base)

def read_trial(job_directory):
    paths = list(job_directory.glob('*/result.json'))
    if len(paths) != 1: raise RuntimeError(f'Expected one official trial result in {job_directory}; found {len(paths)}')
    result = json.loads(paths[0].read_text()); usage = result.get('agent_result') or {}
    timing = result.get('agent_execution') or {}
    duration = None
    if timing.get('started_at') and timing.get('finished_at'):
        duration = (datetime.fromisoformat(timing['finished_at'])-datetime.fromisoformat(timing['started_at'])).total_seconds()
    rewards = (result.get('verifier_result') or {}).get('rewards')
    return {'trialResult': str(paths[0]), 'rewardValid': result.get('reward_valid', False), 'rewards': rewards,
            'exception': (result.get('exception_info') or {}).get('exception_type'), 'agentSeconds': duration,
            'inputTokensIncludingCache': usage.get('n_input_tokens'), 'cacheReadTokens': usage.get('n_cache_tokens'),
            'outputTokens': usage.get('n_output_tokens'), 'estimatedCostUsd': usage.get('cost_usd'),
            'agentMetadata': usage.get('metadata'), 'verifierEnvironmentMode': result.get('verifier_environment_mode')}

async def execute(config):
    from harbor.job import Job
    directory = config.jobs_dir/config.job_name
    if directory.exists(): raise ValueError(f'Refusing to resume or overwrite {directory}')
    # Job.create resolves the official task; retries and existing-run reuse are disabled.
    job = await Job.create(config)
    await job.run()
    return read_trial(directory)

def validation_identity(info):
    with tempfile.TemporaryDirectory() as temporary:
        runtime = bundle(Path(temporary)/'bundle.tar')
    return {'taskHash': verify_task(), 'versions': versions(), 'platform': info['platform'], 'harnessHash': runtime['sha256'],
            'adapterHashes': {name: sha(HERE/name) for name in ('manage.py','science_agent.py','container-probe.mjs','pins.json')}}

def new_directory(label):
    parent = REPO/'experiments/results'; parent.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix=f'science-{label}-', dir=parent))

async def validate(args):
    info = docker_info(); identity = validation_identity(info); directory = new_directory('validation')
    save(directory/'manifest.json', {'kind': 'oracle-nop-validation', **identity, 'docker': info, 'pins': PINS})
    rows = []
    for arm in ('oracle', 'nop'):
        config = job_config(directory, arm, arm, None, info['platform'])
        save(directory/f'{arm}-config.json', config.model_dump(mode='json'))
        row = {'arm': arm, **await execute(config)}; rows.append(row); save(directory/'results.json', rows)
        print(json.dumps(row, indent=2))
        expected = 1 if arm == 'oracle' else 0
        if row['exception'] or not row['rewardValid'] or row['rewards'] != {'reward': expected} or row['verifierEnvironmentMode'] != 'separate':
            raise RuntimeError(f'{arm} validation did not produce a clean expected official reward {expected}. Paid runs remain blocked.')
    runtime = directory/'harness.tar'; bundle(runtime); model = model_info('gpt-6-astra')
    setup_rows = []
    for arm in ARMS:
        config = job_config(directory, 'setup-'+arm, arm, model, info['platform'], runtime)
        config.install_only = True; config.agents[0].env = {}
        save(directory/f'setup-{arm}-config.json', config.model_dump(mode='json'))
        row = {'arm': arm, **await execute(config)}; setup_rows.append(row); save(directory/'setup-results.json', setup_rows)
        if row['exception']: raise RuntimeError(f'{arm} installation check failed; paid runs remain blocked')
    save(CACHE/'validation.json', {'setupRows': setup_rows, 'identity': identity, 'passed': True, 'directory': str(directory), 'rows': rows,
                                  'at': datetime.now(timezone.utc).isoformat()})
    print(f'Oracle passed, no-op failed, and all three agent setups passed. No paid inference. Validation: {directory}')

def check_validation(info):
    path = CACHE/'validation.json'
    if not path.exists(): raise ValueError('Run validate successfully before paid trials')
    record = json.loads(path.read_text())
    if record.get('passed') is not True or record.get('identity') != validation_identity(info): raise ValueError('Validation does not match the current task/runtime/platform; validate again')
    arch = 'arm64' if info['platform'] == 'linux/arm64' else 'x64'
    if sha(CACHE/f'node-{arch}.tar.xz') != PINS['node']['archives'][arch]['sha256']: raise ValueError('Node archive changed; prepare again')
    # Do not trust a stale success stamp without the original official results.
    for arm, expected in [('oracle',1), ('nop',0)]:
        row = read_trial(Path(record['directory'])/'jobs'/arm)
        if row['exception'] or not row['rewardValid'] or row['rewards'] != {'reward': expected}: raise ValueError('Validation evidence is missing or changed')
    for arm in ARMS:
        if read_trial(Path(record['directory'])/'jobs'/('setup-'+arm))['exception']: raise ValueError('Installation validation evidence is missing or changed')
    return record

async def run(args):
    model = model_info(args.model); order = ordered_arms(args.repetitions, args.seed, args.arms)
    if not args.live:
        print(json.dumps({'previewOnly': True, 'model': model['id'], 'thinking': 'high', 'order': order,
                          'taskCommit': PINS['task']['commit'], 'timeoutSeconds': 28800, 'maxTurns': 1000,
                          'maxOutputTokens': model['maxTokens'], 'costStop': None,
                          'next': 'Run doctor, validate, then run --live from an authenticated terminal.'}, indent=2)); return
    if not os.environ.get('OPENAI_API_KEY'): raise ValueError('Set OPENAI_API_KEY in your terminal; no personal credential files are used')
    info = docker_info(); validation = check_validation(info); directory = new_directory('paid')
    runtime = directory/'harness.tar'; runtime_manifest = bundle(runtime)
    manifest = {'kind': 'official-science-task-replication', 'paperExactReplication': False, 'live': True,
                'startedAt': datetime.now(timezone.utc).isoformat(), 'model': model, 'thinking': 'high', 'pins': PINS,
                'versions': versions(), 'docker': info, 'validation': validation, 'order': order, 'seed': args.seed,
                'costStop': None, 'maxTurns': 1000, 'maxOutputTokens': model['maxTokens'], 'taskTimeoutSeconds': 28800,
                'harnessBundle': runtime_manifest, 'source': provenance(directory)}
    save(directory/'manifest.json', manifest)
    print(f'Paid task runs: {directory}\nNo dollar stop. Each trial can run up to eight hours.', flush=True)
    rows = []
    for i, item in enumerate(order):
        verify_task()
        name = f'{i+1:03d}-{item["arm"]}-r{item["repetition"]}'
        config = job_config(directory, name, item['arm'], model, info['platform'], runtime)
        save(directory/f'{name}-config.json', config.model_dump(mode='json'))
        print(f'Starting {name}', flush=True)
        row = {**item, **await execute(config)}; rows.append(row)
        with (directory/'rows.jsonl').open('a') as output: output.write(json.dumps(row)+'\n')
        save(directory/'summary.json', {'manifest': str(directory/'manifest.json'), 'plannedTrials': len(order), 'attemptedTrials': len(rows), 'rows': rows})
        print(json.dumps(row, indent=2), flush=True)
        if row['exception'] or not row['rewardValid']: raise RuntimeError('Execution error or missing valid reward; stopped rather than treating it as a clean scientific result. Inspect preserved results.')
    print(f'Finished. Official results and usage: {directory}/summary.json')

def main():
    parser = argparse.ArgumentParser(description='Pinned Terminal-Bench Science replication; prepare/validate never call a model.')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('prepare'); sub.add_parser('doctor'); sub.add_parser('validate'); sub.add_parser('test')
    p = sub.add_parser('run'); p.add_argument('--live', action='store_true'); p.add_argument('--model', default='gpt-6-astra')
    p.add_argument('--repetitions', type=int, default=1); p.add_argument('--seed', type=int, default=42)
    p.add_argument('--arms', nargs='+', choices=ARMS, default=list(ARMS), help='Select arms for a fresh run; previous results are never replaced')
    args = parser.parse_args()
    if args.command == 'test':
        command([sys.executable, '-m', 'unittest', 'discover', '-s', str(HERE), '-p', 'test_*.py', '-v'])
    elif args.command == 'prepare': prepare()
    elif args.command == 'doctor':
        report = {'taskHash': verify_task(), 'versions': versions(), 'docker': docker_info()}
        print(json.dumps(report, indent=2))
    elif args.command == 'validate': asyncio.run(validate(args))
    else: asyncio.run(run(args))

if __name__ == '__main__':
    try: main()
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        print(str(exc), file=sys.stderr); sys.exit(2)
