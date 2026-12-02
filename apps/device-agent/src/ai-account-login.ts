import type { Logger } from 'pino';
import { config } from './config';
import * as aiAutopilot from './ai-autopilot';
import { extractJsonFromText } from './ai-autopilot';

export type LoginAction = 'identifier' | 'login_options' | 'verification_options';

export async function suggestLoginAction(
  input: {
    platform: 'tiktok' | 'instagram';
    phase: 'login' | 'verification';
    actions: LoginAction[];
    apiKey?: string;
  },
  logger: Logger,
): Promise<LoginAction | undefined> {
  const apiKey = input.apiKey || config.CLAUDEHUB_API_KEY;
  if (!apiKey || apiKey.startsWith('change_me') || !input.actions.length) return undefined;
  try {
    const response = await aiAutopilot.queryClaudeHubVision({
      apiKey,
      baseUrl: config.CLAUDEHUB_BASE_URL,
      model: config.CLAUDEHUB_MODEL,
      timeoutMs: 6_000,
      logger,
      systemPrompt: 'You assist a user signing in to their account. Choose a listed standard navigation action or manual. ' +
        'identifier means the single non-password field on an explicit login form. ' +
        'login_options and verification_options open the app’s existing choices. ' +
        'Return JSON with only the key action. If uncertain, use manual.',
      // These values are produced locally. Never send screen text, XML, images, or credentials.
      userPrompt: JSON.stringify({ app: input.platform, phase: input.phase, actions: input.actions }),
    });
    const action = extractJsonFromText<{ action?: unknown }>(response)?.action;
    const allowed = input.actions.find((candidate) => candidate === action);
    if (allowed) logger.info({ platform: input.platform, action: allowed }, 'account-login: ClaudeHub selected a navigation action');
    return allowed;
  } catch {
    logger.warn({ platform: input.platform }, 'account-login: ClaudeHub advice unavailable');
    return undefined;
  }
}
