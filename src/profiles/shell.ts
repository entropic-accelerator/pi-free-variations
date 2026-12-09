import { defineExtension, section } from '@earendil-works/pi-durable';
import { createShellTool } from '../freehand/bash.js';

// Describes only implemented behavior. Do not claim editable context or a meter yet.
export const SHELL_PROMPT = 'You are a coding agent in a minimal loop. You choose how to approach the task. Your tool is bash. The framework executes your tool calls and returns their results. Replying without a tool call ends the run.';
export function createShellProfile(sessionDirectory: string) {
  return defineExtension({
    name: 'pi-freehand.shell',
    sections: [section('runtime', () => SHELL_PROMPT, { tag: false }), section('cwd', (input) => input.env?.cwd)],
    tools: [createShellTool(sessionDirectory)],
  });
}
