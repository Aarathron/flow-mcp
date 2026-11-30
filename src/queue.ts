import { randomUUID } from "node:crypto";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

// Google's abuse checks, not the prompt: Flow fails the tile with "We noticed some unusual activity ... You have not
// been charged" (every submission from a data-centre server with a new browser profile, 2026-11-30). Each retry is one
// more flagged request on the user's account, so nothing retries it and the rest of the queue is not started.
export const GOOGLE_REFUSAL = /unusual activity/i;
export const refusedByGoogle = (reason: string): string =>
  `Google refused this generation: "${reason}" Nothing was charged. The refusal comes from Google's abuse checks, not ` +
  `the prompt, so flow-mcp stopped instead of retrying: every retry is another flagged request on your account. Make ` +
  `one image by hand in Flow before using the tool again. flow-mcp is built to run on your own computer; this was ` +
  `seen when it ran on a data-centre server.`;

export type DownloadQuality = "original" | "upscaled" | "1080p" | "2k" | "4k" | "gif";

export interface EditRegion {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  points?: { x: number; y: number }[];
}

export interface SceneParams {
  prompt: string;
  type: "video" | "image";
  max_credits: number;
  duration?: number;
  resolution?: "360p" | "720p";
  model?: string;
  aspect_ratio?: "16:9" | "9:16" | "1:1" | "4:3" | "3:4";
  variants?: number;
  camera_control?: string;
  first_frame?: string;
  first_frame_at?: number;
  last_frame?: string;
  reference_images?: string[];
  chain_from?: string;
  reference_from?: string;
  edit_asset?: string;
  edit_mode?: "restyle" | "insert" | "remove";
  edit_region?: EditRegion;
  edit_reference?: string;
  image_edit_asset?: string;
  image_edit_file?: string;
  image_edit_mode?: "edit" | "inpaint" | "remove" | "insert";
  scene_action?: "create" | "add_clips" | "extend" | "jump_to" | "download";
  scene_name?: string;
  scene_clips?: string[];
  scene_download?: boolean;
  agent_scenes?: string[];
  // Multi-clip video / conversational Flow Agent runs.
  agent_video_scenes?: string[];
  agent_instructions?: string;
  // The scene number each agent scene is saved as. A retry of scenes 7 and 12 keeps scene-07 and scene-12; without it
  // the numbers run on from file_stem.
  agent_numbers?: number[];
  // Reference images for an agent batch: attached once as ingredients in the agent composer (absolute paths, uploaded
  // once, or "asset:<title>"), with a short name each, plus which of them every scene uses (names, per scene).
  agent_refs?: { image: string; name: string }[];
  agent_scene_refs?: string[][];
  // Flow asset names of agent_refs after upload, so a retry round re-attaches without uploading again.
  agent_ref_assets?: string[];
  continue_from?: string;
  attach?: string[];
  continue_mode?: "exact" | "likeness";
  retries?: number;
  download_quality?: DownloadQuality;
  output_dir: string;
  file_stem: string;
}

export interface Job {
  id: string;
  status: JobStatus;
  params: SceneParams;
  files: string[];
  attempts: number;
  credits?: number;
  progress?: string;
  note?: string;
  error?: string;
  // Scene numbers a batch still could not make after all its own retries; flow_retry redoes just these.
  failed_scenes?: number[];
  createdAt: string;
  finishedAt?: string;
}

export type JobRunner = (job: Job) => Promise<string[]>;

// Flow is driven like a careful person would: one generation at a time, with a
// randomised pause between them.
const PAUSE_MIN_MS = Number(process.env.FLOW_MCP_PAUSE_MIN_S ?? 25) * 1000;
const PAUSE_MAX_MS = Number(process.env.FLOW_MCP_PAUSE_MAX_S ?? 70) * 1000;

export class JobQueue {
  private jobs = new Map<string, Job>();
  private working = false;
  private lastFinished = 0;
  pausedReason: string | null = null;

  constructor(private runner: JobRunner) {}

  add(params: SceneParams): Job {
    const job: Job = {
      id: randomUUID().slice(0, 8),
      status: "queued",
      params,
      files: [],
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    void this.work();
    return job;
  }

  get busy(): boolean {
    return this.list().some((j) => j.status === "running");
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  // Puts a failed or cancelled job back in line with the same settings and file name.
  retry(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && (job.status === "failed" || job.status === "cancelled")) {
      job.status = "queued";
      job.error = undefined;
      job.finishedAt = undefined;
      void this.work();
    }
    return job;
  }

  // After a refusal from Google's abuse checks, sending the rest of the queue would only add flagged requests. The jobs
  // stay listed as cancelled, so flow_retry can start any of them once Flow works by hand again.
  private stopQueued(cause: string): void {
    for (const j of this.jobs.values()) {
      if (j.status !== "queued") continue;
      j.status = "cancelled";
      j.error = `Not started: Google refused job ${cause} as unusual activity, so the queue stopped. flow_retry runs it later.`;
      j.finishedAt = new Date().toISOString();
    }
  }

  cancel(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
    }
    return job;
  }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const job = this.list().find((j) => j.status === "queued");
        if (!job) return;
        if (this.lastFinished) {
          const pause = PAUSE_MIN_MS + Math.random() * (PAUSE_MAX_MS - PAUSE_MIN_MS);
          const remaining = this.lastFinished + pause - Date.now();
          if (remaining > 0) {
            this.pausedReason = `pacing: next generation in ${Math.ceil(remaining / 1000)}s`;
            await new Promise((r) => setTimeout(r, remaining));
            this.pausedReason = null;
          }
        }
        if (job.status !== "queued") continue;
        job.status = "running";
        job.attempts++;
        try {
          job.files = await this.runner(job);
          job.status = "done";
          job.error = undefined;
        } catch (err) {
          job.error = err instanceof Error ? err.message : String(err);
          // Failed tiles are already retried inside Flow (its own Retry button); only an agent that produced nothing
          // is re-queued here. Timeouts are never retried automatically: they may still have spent credits.
          const retryable = /agent finished without creating/i.test(job.error);
          job.status = retryable && job.attempts <= (job.params.retries ?? 1) ? "queued" : "failed";
        }
        job.finishedAt = new Date().toISOString();
        this.lastFinished = Date.now();
        // A batch can end "done" with some images refused, so the note counts too.
        if (GOOGLE_REFUSAL.test(`${job.error ?? ""} ${job.note ?? ""}`)) this.stopQueued(job.id);
      }
    } finally {
      this.working = false;
    }
  }
}
