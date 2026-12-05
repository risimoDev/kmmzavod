/**
 * Client for the smart editor microservice (apps/editor).
 *
 * The editor is stateless like the publisher: the orchestrator owns the DB and
 * MinIO. It presigns each source (and any shared voiceover / BGM), sends them in,
 * and persists what the editor returns. Two phases:
 *   • analyze → per-source analysis + a proposed storyboard (EDL clips).
 *   • render  → final clip(s) for the user-confirmed, possibly-edited EDL.
 */
import axios from 'axios';
import { internalHttp } from './internal-http';
import { config } from '../config';

const BASE = config.EDITOR_URL.replace(/\/+$/, '');

export type EditGeometry = 'highlights' | 'mix';
export type EditMode = 'uniquify_source' | 'smart_montage';
export type EditAudioMode = 'keep' | 'replace';
export type EditAspect = '9:16' | '1:1' | '16:9' | '4:5';
export type EditPace = 'calm' | 'normal' | 'fast';
/** Must match apps/editor ANALYSIS_VERSION — older cached analyses are recomputed. */
export const EDITOR_ANALYSIS_VERSION = 2;

export interface EdlSegment {
  src_idx: number;
  start: number;
  end: number;
  score: number;
}

export interface SubtitleLine {
  start: number;
  end: number;
  text: string;
  words?: { start: number; end: number; text: string }[];
}

export interface EdlClip {
  title: string;
  included: boolean;
  order: number;
  segments: EdlSegment[];
  transcript_snippet: string;
  thumb_b64?: string | null;
  /** Output-timeline subtitles (proposed at analyze, user-editable, burned at render). */
  subtitles?: SubtitleLine[] | null;
  /** xfade transitions (voiceover mix) vs hard cuts; null = legacy EDL. */
  transitions?: boolean | null;
  /** Caveat for the storyboard (e.g. not enough footage). */
  warning?: string;
  /** Per-clip AI voiceover (presigned) + its script for subtitle spelling. */
  voiceover_url?: string | null;
  voiceover_text?: string;
}

export interface SourceAnalysis {
  storage_key: string;
  duration_sec: number;
  width: number;
  height: number;
  fps: number;
  scene_breaks: number[];
  audio_energy: [number, number][];
  beats: number[];
  transcript: unknown[];
  face_ratio: number;
  motion_score: number;
  analysis_version?: number;
  transcribed?: boolean;
  transcript_error?: string | null;
}

export interface AnalyzeResult {
  projectId: string;
  sources: SourceAnalysis[];
  clips: EdlClip[];
}

export interface RenderedClip {
  title: string;
  output_key: string;
  thumbnail_key: string | null;
  duration_sec: number;
  width: number;
  height: number;
  file_size_bytes: number;
  phash: string | null;
  transcript: unknown[];
  scene_breaks: number[];
}

export interface RenderResult {
  projectId: string;
  clips: RenderedClip[];
}

/** Extract a precise message from an axios/other error (status + body). */
export function describeEditorError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const data = err.response?.data;
    let detailStr = '';

    if (typeof data === 'string') {
      detailStr = data;
    } else if (data && typeof data === 'object') {
      const d = (data as Record<string, unknown>).detail;
      if (typeof d === 'string') {
        detailStr = d;
      } else if (Array.isArray(d)) {
        detailStr = d
          .map((item) => {
            if (item && typeof item === 'object') {
              const loc = Array.isArray(item.loc)
                ? item.loc.filter((x: unknown) => x !== 'body').join('.')
                : '';
              const msg = item.msg || item.message || JSON.stringify(item);
              return loc ? `${loc}: ${msg}` : String(msg);
            }
            return String(item);
          })
          .join('; ');
      } else if (d && typeof d === 'object') {
        detailStr = JSON.stringify(d);
      } else if ('message' in data && typeof (data as any).message === 'string') {
        detailStr = (data as any).message;
      } else {
        detailStr = JSON.stringify(data);
      }
    }

    const body = detailStr || err.message;
    return `HTTP ${status ?? '?'}: ${body.slice(0, 800)}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export const editorService = {
  async analyze(opts: {
    projectId: string;
    tenantId: string;
    mode: EditMode;
    geometry: EditGeometry;
    sourceUrls: string[];
    useVision: boolean;
    targetClipCount: number;
    targetClipSeconds: number;
    audioMode?: EditAudioMode;
    seed?: number | null;
    variantCount?: number;
    pace?: EditPace;
    hookFirst?: boolean;
    transition?: 'auto' | 'cut' | 'animated';
    /** Per source (aligned to sourceUrls): already-used [start, end] ranges. */
    excludeRanges?: [number, number][][];
    /** Per source: reusable previous analysis (null = analyse). */
    cachedAnalyses?: (SourceAnalysis | null)[];
  }): Promise<AnalyzeResult> {
    const res = await internalHttp.post(`${BASE}/analyze`, {
      project_id: opts.projectId,
      tenant_id: opts.tenantId,
      mode: opts.mode,
      geometry: opts.geometry,
      source_urls: opts.sourceUrls,
      use_vision: opts.useVision,
      target_clip_count: opts.targetClipCount,
      target_clip_seconds: opts.targetClipSeconds,
      audio_mode: opts.audioMode ?? 'keep',
      seed: opts.seed ?? null,
      variant_count: opts.variantCount ?? 1,
      pace: opts.pace ?? 'normal',
      hook_first: opts.hookFirst ?? true,
      transition: opts.transition ?? 'auto',
      exclude_ranges: opts.excludeRanges ?? [],
      cached_analyses: opts.cachedAnalyses ?? [],
    }, { timeout: 1_800_000 }); // analysis (Whisper on long sources) can be slow
    return {
      projectId: res.data.project_id,
      sources: res.data.sources ?? [],
      clips: res.data.clips ?? [],
    };
  },

  async render(opts: {
    projectId: string;
    tenantId: string;
    mode: EditMode;
    outputKeyPrefix: string;
    sourceUrls: string[];
    clips: EdlClip[];
    aspect: EditAspect;
    fps: number;
    smartCrop: boolean;
    audioMode: EditAudioMode;
    subtitleStyle: string;
    dynamicSubtitles?: boolean;
    transition?: 'auto' | 'cut' | 'animated';
    trimVoiceIntro?: boolean;
    voiceoverUrl?: string | null;
    bgmUrl?: string | null;
    geometry?: EditGeometry;
    seed?: number;
    voiceoverText?: string;
  }): Promise<RenderResult> {
    const res = await internalHttp.post(`${BASE}/render`, {
      project_id: opts.projectId,
      tenant_id: opts.tenantId,
      mode: opts.mode,
      output_key_prefix: opts.outputKeyPrefix,
      source_urls: opts.sourceUrls,
      clips: opts.clips,
      aspect: opts.aspect,
      fps: opts.fps,
      smart_crop: opts.smartCrop,
      audio_mode: opts.audioMode,
      subtitle_style: opts.subtitleStyle,
      dynamic_subtitles: opts.dynamicSubtitles ?? false,
      transition: opts.transition ?? 'auto',
      trim_voice_intro: opts.trimVoiceIntro ?? false,
      voiceover_url: opts.voiceoverUrl ?? null,
      bgm_url: opts.bgmUrl ?? null,
      geometry: opts.geometry ?? null,
      seed: opts.seed ?? 0,
      voiceover_text: opts.voiceoverText ?? '',
    }, { timeout: 3_600_000 }); // full render of multiple clips
    return {
      projectId: res.data.project_id,
      clips: res.data.clips ?? [],
    };
  },
};
