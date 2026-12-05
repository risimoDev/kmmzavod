import { z } from 'zod';

export const montageOptionsSchema = z.object({
  hook: z.enum(['off', 'yasumo']).optional(),
  transition: z.enum(['auto', 'cut', 'animated']).optional(),
  dynamicSubtitles: z.boolean().optional(),
  expressiveVoice: z.boolean().optional(),
  nativeStory: z.boolean().optional(),
});
