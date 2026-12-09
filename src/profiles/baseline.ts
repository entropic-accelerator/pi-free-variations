import { defineExtension, section } from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';

export const BASELINE_PROMPT = 'You are a coding assistant. Help the user with their task using the available tools.';
export const Baseline = defineExtension({
  name: 'pi-freehand.baseline',
  sections: [section('runtime', () => BASELINE_PROMPT, { tag: false })],
});
export const baselineExtensions = [CodingTools, Baseline];
