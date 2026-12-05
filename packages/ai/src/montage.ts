import { splitSentences, stripEmotionTags } from './text';

export interface MontageOptions {
  hook?: 'off' | 'yasumo';
  transition?: 'auto' | 'cut' | 'animated';
  dynamicSubtitles?: boolean;
  expressiveVoice?: boolean;
  nativeStory?: boolean;
}

export function montageOptions(value: unknown): MontageOptions {
  return value && typeof value === 'object' ? value as MontageOptions : {};
}

export function nativeMontage(options: MontageOptions): boolean {
  return options.nativeStory === true || options.hook === 'yasumo';
}

export function preserveMontage(options: MontageOptions): boolean {
  return options.hook === 'yasumo' || options.dynamicSubtitles === true || options.expressiveVoice === true
    || options.transition === 'cut' || options.transition === 'animated';
}

export function montageVoiceSpeed(speed: number, options: MontageOptions): number {
  return options.expressiveVoice === true ? Math.max(1.15, speed) : speed;
}

export function expressiveText(text: string): string {
  const sentences = splitSentences(stripEmotionTags(text));
  const beat = sentences.length > 2 ? Math.floor(sentences.length / 2) : 1;
  return sentences.map((sentence, i) => i === 0 ? `[surprised] ${sentence}`
    : i === beat ? `[confident] ${sentence}` : sentence).join(' ');
}
