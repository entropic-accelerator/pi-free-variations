"""Harbor adapters. Agent code runs inside the task container, never on the host."""
from __future__ import annotations
import asyncio
import json
import shlex
import tempfile
from pathlib import Path
from harbor.agents.base import BaseAgent
from harbor.models.agent.context import AgentContext
from freehand.integrations.harbor import FreehandAgent

ROOT = '/pi-freehand'

async def checked(env, command, **kwargs):
    result = await env.exec(command, **kwargs)
    if result.return_code != 0:
        raise RuntimeError(f'Container command failed ({result.return_code}): {((result.stdout or "") + (result.stderr or ""))[-2000:]}')
    return result

async def stop_process(env, root):
    # Only a PID created by this adapter, in the isolated task container.
    command = f'''python3 - <<'PY'
import os, signal, time
from pathlib import Path
p=Path({root!r})/'run.pid'
if p.exists():
 try:
  pid=int(p.read_text())
  if pid>1:
   os.kill(pid,signal.SIGTERM)
   for _ in range(50):
    time.sleep(.1)
    try: os.kill(pid,0)
    except ProcessLookupError: break
   else: os.kill(pid,signal.SIGKILL)
 except (ValueError,ProcessLookupError): pass
PY'''
    await env.exec(command, timeout_sec=15)

async def tracked_run(environment, command, root, **kwargs):
    wrapper = f'echo $$ > {shlex.quote(root)}/run.pid; exec {command}'
    try:
        return await environment.exec('sh -c ' + shlex.quote(wrapper), **kwargs)
    except asyncio.CancelledError:
        # Stop paid inference before Harbor moves on to collection/verification.
        await asyncio.shield(stop_process(environment, root))
        raise

class PiAgent(BaseAgent):
    def __init__(self, *args, bundle=None, node_archive=None, profile='baseline', thinking='high', max_turns=1000,
                 max_output_tokens=128000, deadline_seconds=28800, **kwargs):
        super().__init__(*args, **kwargs)
        if profile not in ('baseline', 'freehand'): raise ValueError('Science arms are baseline and freehand')
        self.bundle = Path(bundle).resolve(); self.node_archive = Path(node_archive).resolve()
        self.profile, self.thinking = profile, thinking
        self.max_turns, self.max_output_tokens, self.deadline = int(max_turns), int(max_output_tokens), int(deadline_seconds)

    @staticmethod
    def name(): return 'pi-durable-science'
    def version(self): return 'science-adapter/1'

    async def setup(self, environment):
        await checked(environment, f'mkdir -p {ROOT}/app {ROOT}/node {ROOT}/run /app')
        await environment.upload_file(self.bundle, f'{ROOT}/bundle.tar')
        await environment.upload_file(self.node_archive, f'{ROOT}/node.tar.xz')
        # Bootstrap changes no task data, Python packages or system Node installation.
        # Python's lzma avoids depending on an xz executable in a slim task image.
        script = f'''set -euo pipefail
unset OPENAI_API_KEY ANTHROPIC_API_KEY
python3 - <<'PY'
import tarfile
for source,dest in [('{ROOT}/node.tar.xz','{ROOT}/node'),('{ROOT}/bundle.tar','{ROOT}/app')]:
 with tarfile.open(source) as t: t.extractall(dest,filter='data')
PY
NODE=$(find {ROOT}/node -mindepth 1 -maxdepth 1 -type d | head -1)
export PATH="$NODE/bin:$PATH"
# Official Node on ARM Linux needs libatomic, absent from this pinned slim image.
# Install a harness runtime dependency, not a task or verifier modification.
if ! dpkg-query -W -f='${{Status}}' libatomic1 2>/dev/null | grep -q 'install ok installed'; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libatomic1
fi
dpkg-query -W libatomic1
node --version
cd {ROOT}/app
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
node --version
node container-probe.mjs {ROOT}/probes
'''
        result = await environment.exec('bash -c ' + shlex.quote(script), timeout_sec=1200)
        output = (result.stdout or '') + (result.stderr or '')
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        (self.logs_dir / 'setup.log').write_text(output)
        if result.return_code != 0:
            raise RuntimeError(f'Pi setup failed ({result.return_code}); see agent/setup.log: {output[-2000:]}')

    async def run(self, instruction, environment, context: AgentContext):
        provider, model = (self.model_name or '').split('/', 1)
        if provider != 'openai': raise ValueError('This replication currently supports OpenAI for all three arms')
        job = {'directory': f'{ROOT}/run', 'workspace': '/app', 'provider': provider, 'model': model,
               'profile': self.profile, 'thinking': self.thinking, 'prompt': instruction,
               'limits': {'maxRequests': self.max_turns, 'maxTurns': self.max_turns, 'maxOutputTokens': self.max_output_tokens,
                          'deadlineMs': self.deadline * 1000, 'maxCostUsd': 1.7976931348623157e308}}
        # No cost stop for this experiment. The finite sentinel only adapts the existing worker API.
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'job.json'; path.write_text(json.dumps(job)); path.chmod(0o644)
            await environment.upload_file(path, f'{ROOT}/run/job.json')
        command = f'''NODE=$(find {ROOT}/node -mindepth 1 -maxdepth 1 -type d | head -1); export PATH="$NODE/bin:$PATH"; exec node {ROOT}/app/dist/benchmark/worker.js {ROOT}/run/job.json > {ROOT}/run/worker.stdout.log 2> {ROOT}/run/worker.stderr.log'''
        result = None
        try:
            result = await tracked_run(environment, 'bash -c ' + shlex.quote(command), ROOT, cwd='/app')
        finally:
            # Metadata/journal survives failed submissions, too. No reopen/replay of a durable session.
            await asyncio.shield(environment.download_dir(f'{ROOT}/run', self.logs_dir / 'harness'))
            self._collect(context, result.return_code if result else None)
        if result.return_code not in (0, 1): raise RuntimeError(f'Pi worker startup failed: exit {result.return_code}')

    def _collect(self, context, return_code):
        folder = self.logs_dir / 'harness'; path = folder / 'dispatches.jsonl'
        events = []; damaged = False
        if path.exists():
            for line in path.read_text().splitlines():
                try: events.append(json.loads(line))
                except ValueError: damaged = True
        starts = [e for e in events if e['kind'] == 'start']; ends = [e for e in events if e['kind'] == 'finish']
        context.n_input_tokens = sum(e['usage']['input'] + e['usage']['cacheRead'] + e['usage']['cacheWrite'] for e in ends)
        context.n_cache_tokens = sum(e['usage']['cacheRead'] for e in ends)
        context.n_output_tokens = sum(e['usage']['output'] for e in ends)
        context.cost_usd = sum(e['usage']['cost']['total'] for e in ends)
        report = folder / 'worker-result.json'
        worker = json.loads(report.read_text()) if report.exists() else None
        transcript = folder / 'transcript.json'
        entries = json.loads(transcript.read_text()) if transcript.exists() else []
        tool_calls = sum(1 for entry in entries for message in (entry.get('model') or []) if message['role'] == 'assistant'
                         for part in message['content'] if part['type'] == 'toolCall')
        outcomes = [(entry.get('data') or {}).get('outcome') for entry in entries if entry['kind'] == 'pi-freehand.context-revision']
        context.metadata = {'harness': 'pi-durable', 'profile': self.profile, 'adapter_version': self.version(),
                            'worker_exit': return_code, 'completed': worker.get('completed') if worker else None,
                            'model_dispatches': len(starts), 'transcript_available': transcript.exists(),
                            'tool_calls': tool_calls if transcript.exists() else None,
                            'context_edits_accepted': outcomes.count('accepted') if transcript.exists() else None,
                            'context_edits_rejected': outcomes.count('rejected') if transcript.exists() else None, 'cache_write_tokens': sum(e['usage']['cacheWrite'] for e in ends),
                            'cost_estimated': any(e['usage']['cost'].get('totalFromProvider') is not True for e in ends),
                            'accounting_incomplete': damaged or not worker or any(not any(f['ordinal']==s['ordinal'] for f in ends) for s in starts)
                               or any(e['stopReason'] in ('error','aborted') for e in ends)}

class _TrackedEnvironment:
    def __init__(self, environment, root): self.environment, self.root = environment, root
    def __getattr__(self, name): return getattr(self.environment, name)
    async def exec(self, command, **kwargs):
        if command == f'bash {self.root}/src/run.sh':
            return await tracked_run(self.environment, command, self.root, **kwargs)
        return await self.environment.exec(command, **kwargs)

class UpstreamAgent(FreehandAgent):
    """Unmodified upstream runtime/adapter with cancellation-safe process execution.

    Settings overrides (model, pricing, cwd, output/turn limits) are recorded by the runner.
    """
    # The upstream runtime accepts this setting; Harbor 0.28 additionally requires
    # an explicit capability declaration during preflight. Do not patch runtime code.
    capabilities = FreehandAgent.capabilities.model_copy(update={'reasoning_effort': True})

    async def run(self, instruction, environment, context):
        wrapper = _TrackedEnvironment(environment, self.root)
        try:
            await super().run(instruction, wrapper, context)
        finally:
            meta = context.metadata or {}
            meta['integration_wrapper'] = 'science-adapter/1; stop remote PID on cancellation'
            meta['accounting_completeness'] = 'upstream-reported; failed or interrupted requests may be unreported'
            context.metadata = meta
