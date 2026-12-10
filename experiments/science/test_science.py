"""Credential-free adapter/protocol tests. These do not claim container validation."""
import asyncio
import json
import os
import tarfile
import tempfile
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import manage
from science_agent import PiAgent, UpstreamAgent, tracked_run, _TrackedEnvironment
from harbor.agents.factory import AgentFactory
from harbor.models.agent.context import AgentContext
from harbor.models.task.task import Task

class ProtocolTests(unittest.TestCase):
    def test_official_task_is_pinned_with_separate_verifier(self):
        self.assertEqual(len(manage.verify_task()),64)
        task = Task(manage.TASK)
        self.assertEqual(task.config.agent.timeout_sec,28800)
        self.assertEqual(task.config.environment.cpus,4)
        self.assertEqual(task.config.environment.memory_mb,12288)
        self.assertEqual(task.config.verifier.environment_mode.value,'separate')
        self.assertIn('Do not cheat',task.instruction)

    def test_task_mutation_is_not_silently_accepted(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(manage, 'TASK', Path(tmp)):
            with self.assertRaisesRegex(ValueError,'changed or missing'): manage.verify_task()

    def test_arm_order_is_deterministic_and_rotates(self):
        a = manage.ordered_arms(3,42)
        self.assertEqual(a,manage.ordered_arms(3,42));self.assertEqual(len(a),9)
        self.assertEqual(len({a[i]['arm'] for i in [0,3,6]}),3)
        for i in range(0,9,3): self.assertEqual({x['arm'] for x in a[i:i+3]},set(manage.ARMS))

    def test_single_arm_rerun_keeps_other_trials_untouched(self):
        self.assertEqual(manage.ordered_arms(1,42,['upstream']),[{'arm':'upstream','repetition':1}])
        with self.assertRaises(ValueError): manage.ordered_arms(1,42,['upstream','upstream'])

    def test_runtime_bundle_contains_no_task_answers_keys_or_host_dependencies(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'bundle.tar'; manifest=manage.bundle(path)
            with tarfile.open(path) as archive:
                names=archive.getnames()
            self.assertIn('dist/benchmark/worker.js',names)
            self.assertEqual(manifest['sha256'],manage.sha(path))
            self.assertTrue(all(n in ('package.json','package-lock.json','container-probe.mjs') or n.startswith('dist/') for n in names))
            self.assertFalse(any('node_modules' in n or '.env' in n or 'ground_truth' in n for n in names))

    def test_extracted_runtime_probe_runs_real_bash_without_model_access(self):
        with tempfile.TemporaryDirectory(dir=manage.CACHE) as tmp:
            root=Path(tmp); path=root/'bundle.tar';manage.bundle(path)
            with tarfile.open(path) as archive: archive.extractall(root/'app',filter='data')
            env={k:v for k,v in os.environ.items() if k not in ('OPENAI_API_KEY','ANTHROPIC_API_KEY')}
            result=subprocess.run(['node',str(root/'app/container-probe.mjs'),str(root/'probes')],env=env,capture_output=True,text=True,timeout=30)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertIn('baseline: durable session',result.stdout);self.assertIn('freehand: durable session',result.stdout)

    def test_all_live_configs_use_same_model_reasoning_and_no_raw_secret(self):
        model=manage.model_info('gpt-6-astra')
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ,{'OPENAI_API_KEY':'dummy-science-test-key'}):
            directory=Path(tmp); runtime=directory/'bundle.tar';manage.bundle(runtime)
            for arm in manage.ARMS:
                config=manage.job_config(directory,arm,arm,model,'linux/arm64',runtime)
                self.assertEqual(config.n_samples,1);self.assertEqual(config.n_concurrent_trials,1);self.assertEqual(config.retry.max_retries,0)
                self.assertEqual(config.agents[0].model_name,'openai/gpt-6-astra')
                self.assertNotIn('dummy-science-test-key',config.model_dump_json())
                AgentFactory.run_preflight(config.agents[0])
                agent=AgentFactory.create_agent_from_config(config.agents[0],logs_dir=directory)
                self.assertEqual(agent.extra_env['OPENAI_API_KEY'],'dummy-science-test-key')
                if arm == 'upstream':
                    self.assertIsInstance(agent,UpstreamAgent)
                    actual=agent._config()
                    self.assertEqual(actual['reasoning_effort'],'high');self.assertEqual(actual['workdir'],'/app')
                    self.assertFalse(actual['stream']);self.assertFalse(actual['prompt_cache_key'])
                    self.assertEqual(actual['max_turns'],1000);self.assertEqual(actual['max_output_tokens'],model['maxTokens'])
                    self.assertEqual(actual['pricing_per_token']['long_above'],272000)
                else:
                    self.assertEqual(agent.thinking,'high');self.assertEqual(agent.max_turns,1000)
                    self.assertEqual(agent.max_output_tokens,model['maxTokens'])

    def test_oracle_nop_configs_have_no_model_or_credentials(self):
        with tempfile.TemporaryDirectory() as tmp:
            for arm in ('oracle','nop'):
                config=manage.job_config(Path(tmp),arm,arm,None,'linux/arm64')
                self.assertIsNone(config.agents[0].model_name);self.assertEqual(config.agents[0].env,{})

    def test_validation_gate_requires_original_official_evidence(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(manage,'CACHE',Path(tmp)):
            with self.assertRaisesRegex(ValueError,'validate successfully'): manage.check_validation({'platform':'linux/arm64'})
            manage.save(Path(tmp)/'validation.json',{'passed':True,'identity':{},'directory':tmp})
            with self.assertRaisesRegex(ValueError,'does not match'): manage.check_validation({'platform':'linux/arm64'})

class AdapterTests(unittest.IsolatedAsyncioTestCase):
    async def test_pi_setup_uploads_only_runtime_and_node(self):
        with tempfile.TemporaryDirectory() as tmp:
            env=SimpleNamespace(exec=AsyncMock(return_value=SimpleNamespace(return_code=0,stdout='node version',stderr='')),upload_file=AsyncMock())
            agent=PiAgent(logs_dir=Path(tmp),model_name='openai/gpt-6-astra',bundle=f'{tmp}/bundle.tar',node_archive=f'{tmp}/node.tar.xz')
            await agent.setup(env)
            self.assertEqual(env.upload_file.await_count,2)
            script=env.exec.call_args_list[-1].args[0]
            self.assertIn('unset OPENAI_API_KEY',script);self.assertIn('--ignore-scripts',script)
            self.assertNotIn('ground_truth',script)

    async def test_setup_failure_preserves_combined_output_before_raising(self):
        with tempfile.TemporaryDirectory() as tmp:
            env=SimpleNamespace(exec=AsyncMock(side_effect=[
                SimpleNamespace(return_code=0,stdout='',stderr=None),
                SimpleNamespace(return_code=127,stdout='node: missing libatomic.so.1',stderr=None),
            ]),upload_file=AsyncMock())
            agent=PiAgent(logs_dir=Path(tmp),model_name='openai/gpt-6-astra',bundle='unused',node_archive='unused')
            with self.assertRaisesRegex(RuntimeError,'missing libatomic'):
                await agent.setup(env)
            self.assertIn('libatomic.so.1',(Path(tmp)/'setup.log').read_text())
            script=env.exec.call_args_list[-1].args[0]
            self.assertIn('set -euo pipefail',script)
            self.assertIn('install -y --no-install-recommends libatomic1',script)

    async def test_metadata_counts_cached_input_once_and_marks_unfinished_calls(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder=Path(tmp)/'harness';folder.mkdir()
            events=[{'kind':'start','ordinal':1}, {'kind':'finish','ordinal':1,'stopReason':'stop','usage':{'input':10,'cacheRead':20,'cacheWrite':30,'output':4,'cost':{'total':0.1}}}, {'kind':'start','ordinal':2}]
            (folder/'dispatches.jsonl').write_text('\n'.join(json.dumps(e) for e in events))
            (folder/'transcript.json').write_text(json.dumps([{'kind':'metadata','model':None}]))
            agent=PiAgent(logs_dir=Path(tmp),model_name='openai/gpt-6-astra',bundle='unused',node_archive='unused')
            context=AgentContext();agent._collect(context,None)
            self.assertEqual(context.n_input_tokens,60);self.assertEqual(context.n_cache_tokens,20)
            self.assertEqual(context.n_output_tokens,4);self.assertTrue(context.metadata['accounting_incomplete'])

    async def test_cancellation_stops_remote_model_process_before_collection(self):
        env=SimpleNamespace(exec=AsyncMock(side_effect=asyncio.CancelledError))
        with patch('science_agent.stop_process',new_callable=AsyncMock) as stop:
            with self.assertRaises(asyncio.CancelledError): await tracked_run(env,'node worker.js','/pi-freehand')
            stop.assert_awaited_once_with(env,'/pi-freehand')
            self.assertIn('run.pid',env.exec.call_args.args[0])

    async def test_real_upstream_run_forwards_environment_without_argument_collision(self):
        with tempfile.TemporaryDirectory() as tmp:
            env=SimpleNamespace(exec=AsyncMock(return_value=SimpleNamespace(return_code=0,stdout='',stderr=None)),
                                upload_dir=AsyncMock(),upload_file=AsyncMock(),download_dir=AsyncMock())
            agent=UpstreamAgent(logs_dir=Path(tmp),model_name='openai/gpt-6-astra',reasoning_effort='high')
            await agent.run('Offline wrapper regression test.',env,AgentContext())
            launches=[c for c in env.exec.call_args_list if 'exec bash /freehand/src/run.sh' in c.args[0]]
            self.assertEqual(len(launches),1)
            self.assertEqual(launches[0].kwargs['env'],{'FREEHAND_SESSION':'/freehand'})
            self.assertEqual(launches[0].kwargs['cwd'],'/freehand')
            env.download_dir.assert_awaited()

    async def test_upstream_wrapper_does_not_change_non_runtime_commands(self):
        env=SimpleNamespace(exec=AsyncMock(return_value='ok'))
        proxy=_TrackedEnvironment(env,'/freehand')
        self.assertEqual(await proxy.exec('cat /freehand/.state/meta.json'),'ok')
        env.exec.assert_awaited_once_with('cat /freehand/.state/meta.json')
        with patch('science_agent.tracked_run',new_callable=AsyncMock,return_value='ran') as tracked:
            self.assertEqual(await proxy.exec('bash /freehand/src/run.sh',cwd='/freehand'),'ran')
            tracked.assert_awaited_once()

if __name__ == '__main__': unittest.main()
