import { z } from 'zod';
import type { AgentModel } from './agent.js';
import type { AgentDriverId } from './common.js';
import type { ModelGatewayApi } from './model-gateway.js';

/** CLI sign-in is available for these agents. Other agents use pasted API keys. */
export const AgentLoginAgentSchema = z.enum(['claude-code', 'codex']);

/** Agent with a supported CLI sign-in flow. */
export type AgentLoginAgent = z.infer<typeof AgentLoginAgentSchema>;

/** Provider of a pasted key when a driver can choose between gateway APIs. */
export const AgentKeyProviderSchema = z.enum(['anthropic', 'openai']);

/** Provider of a pasted key when a driver can choose between gateway APIs. */
export type AgentKeyProvider = z.infer<typeof AgentKeyProviderSchema>;

/**
 * Checks whether a driver selects a gateway API from its model's provider prefix.
 * @param driver - The driver ID.
 * @returns True for a multi-provider driver.
 */
export function usesModelProvider(driver: AgentDriverId): boolean {
  return driver === 'opencode' || driver === 'aider';
}

/**
 * Reads the gateway API from a provider-qualified model.
 * @param model - The selected model, if any.
 * @returns The provider, or null when the model does not name one.
 */
export function modelProvider(model: string | null | undefined): ModelGatewayApi | null {
  const [provider, name] = model?.split('/', 2) ?? [];
  const parsed = AgentKeyProviderSchema.safeParse(provider);
  return parsed.success && name !== undefined && name !== '' ? parsed.data : null;
}

const gatewayModels = [
  { id: 'openai/gpt-5.2', label: 'GPT-5.2', isDefault: true, supportedEfforts: [] },
  {
    id: 'anthropic/claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    isDefault: false,
    supportedEfforts: [],
  },
] satisfies AgentModel[];

/** Initial models for the new drivers, before a sandbox reports its catalog. */
export const STARTER_AGENT_MODELS: Readonly<Partial<Record<AgentDriverId, AgentModel[]>>> = {
  'gemini-cli': [
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', isDefault: true, supportedEfforts: [] },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', isDefault: false, supportedEfforts: [] },
  ],
  opencode: gatewayModels,
  aider: gatewayModels,
};
