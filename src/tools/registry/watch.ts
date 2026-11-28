import {
  defineToolModule,
  discriminatedUnionSchema,
  operationSchema,
} from "../types.js";
import { integerSchema, objectSchema, stringSchema } from "../schema.js";
import { textResult } from "../responses.js";
import {
  ToolError,
  ToolExecutionError,
  ToolValidationError,
  toolErrorResult,
  unknownErrorResult,
} from "../errors.js";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../../config.js";
import { encodeGif } from "../../gifEncoder.js";
import { homeDirectory } from "../../hostPaths.js";
import {
  VIDEO_LISTEN_ENV,
  resolveDeviceAddresses,
  videoWatcher,
} from "../../videoWatch.js";
import { frameToPngContent } from "./graphics.js";

const DEFAULT_WAIT_MS = 2000;

const statusArgs = objectSchema({
  description: "Report whether the watcher listens and what it has received.",
  properties: { op: stringSchema({ enum: ["status"] }) },
  required: ["op"],
  additionalProperties: false,
});

const snapshotArgs = objectSchema({
  description: "Return the newest frame the device streamed, as a PNG. Does not contact the device.",
  properties: {
    op: stringSchema({ enum: ["snapshot"] }),
    waitMs: integerSchema({
      description: `When no frame has arrived yet, wait up to this long for one (default ${DEFAULT_WAIT_MS}).`,
      minimum: 0,
      maximum: 30000,
    }),
    maxAgeMs: integerSchema({
      description: "Ask for a fresh frame when the newest is older than this (default 1000). The frame's age is always reported.",
      minimum: 0,
      maximum: 600000,
    }),
  },
  required: ["op"],
  additionalProperties: false,
});

const startArgs = objectSchema({
  description: "Start listening for the device's video stream.",
  properties: {
    op: stringSchema({ enum: ["start"] }),
    port: integerSchema({ description: "UDP port to listen on (default 11000).", minimum: 1, maximum: 65535 }),
    anySource: stringSchema({ description: "Set to \"yes\" to accept packets from any sender instead of only the device.", enum: ["yes", "no"] }),
  },
  required: ["op"],
  additionalProperties: false,
});

const CLIP_DIR_ENV = "C64BRIDGE_CLIP_DIR";

const recordArgs = objectSchema({
  description: "Record the screen for a few seconds into a file.",
  properties: {
    op: stringSchema({ enum: ["record"] }),
    seconds: integerSchema({ description: "How long to record (default 5).", minimum: 1, maximum: 30 }),
    fps: integerSchema({ description: "Frames per second to keep (default 10; a follower server sees at most 4).", minimum: 1, maximum: 25 }),
    format: stringSchema({ description: "gif (default) saves one animated GIF; png saves a numbered PNG per frame.", enum: ["gif", "png"] }),
    background: stringSchema({
      description: "Set to \"yes\" to return at once and keep recording; the file appears when the time is up. Lets you drive the device while it records.",
      enum: ["yes", "no"],
    }),
  },
  required: ["op"],
  additionalProperties: false,
});

const stopArgs = objectSchema({
  description: "Stop listening.",
  properties: { op: stringSchema({ enum: ["stop"] }) },
  required: ["op"],
  additionalProperties: false,
});

function describe(status: ReturnType<typeof videoWatcher.status>): string {
  if (!status.listening) {
    return `The video watcher is not listening. Set ${VIDEO_LISTEN_ENV}=11000 for the server, or use op start.`;
  }
  const parts = [
    status.role === "follower"
      ? `UDP ${status.port} belongs to another c64bridge server (PID ${status.ownerPid ?? "?"}); reading its shared frames`
      : `Listening on UDP ${status.port}`,
    `${status.framesCompleted} frame(s), ${status.packets} packet(s)`,
  ];
  if (status.lastFrameAgeMs !== null) parts.push(`last frame ${status.lastFrameAgeMs} ms ago`);
  if (status.rejectedPackets > 0) {
    parts.push(`${status.rejectedPackets} packet(s) from ${status.lastRejectedFrom} ignored: not the device address(es) ${status.acceptedFrom.join(", ")}`);
  }
  if (status.packets === 0 && status.rejectedPackets === 0) parts.push("nothing has arrived: check the device streams to this computer's address and port");
  return `${parts.join("; ")}.`;
}

export const watchModuleGroup = defineToolModule({
  domain: "watch",
  summary: "Passive view of the device: listen to its video stream and return its latest screen without talking to the device.",
  supportedPlatforms: ["c64u"] as const,
  defaultTags: ["watch", "monitor", "screen"],
  workflowHints: [
    "Use snapshot to see the screen; it reports how old the frame is, and an old frame means the stream has stopped.",
    "Use status first when a snapshot fails: it says whether packets arrive and from where.",
  ],
  tools: [
    {
      name: "c64_watch",
      description: `Passive view of the device screen. The device streams video to this computer; this listens and keeps the newest frame. Set ${VIDEO_LISTEN_ENV} to listen from server start.`,
      summary: "Listen to the video stream and return the latest frame as a PNG without contacting the device.",
      inputSchema: discriminatedUnionSchema({
        description: "Watch operations.",
        variants: [
          operationSchema("status", { description: "Whether the watcher listens and what it has received.", properties: {} }),
          operationSchema("snapshot", {
            description: "The newest frame as a PNG.",
            properties: {
              waitMs: snapshotArgs.jsonSchema.properties?.waitMs ?? {},
              maxAgeMs: snapshotArgs.jsonSchema.properties?.maxAgeMs ?? {},
            },
          }),
          operationSchema("start", {
            description: "Start listening.",
            properties: {
              port: startArgs.jsonSchema.properties?.port ?? {},
              anySource: startArgs.jsonSchema.properties?.anySource ?? {},
            },
          }),
          operationSchema("record", {
            description: "Record a clip to a file on this computer.",
            properties: {
              seconds: recordArgs.jsonSchema.properties?.seconds ?? {},
              fps: recordArgs.jsonSchema.properties?.fps ?? {},
              format: recordArgs.jsonSchema.properties?.format ?? {},
              background: recordArgs.jsonSchema.properties?.background ?? {},
            },
          }),
          operationSchema("stop", { description: "Stop listening.", properties: {} }),
        ],
      }),
      operationEffects: { status: "read", snapshot: "read", record: "write", start: "write", stop: "write" },
      tags: ["watch", "monitor", "grouped"],
      examples: [
        { name: "See the screen", description: "Latest frame", arguments: { op: "snapshot" } },
        { name: "Check the link", description: "Is video arriving?", arguments: { op: "status" } },
      ],
      async execute(args, ctx) {
        try {
          const op = (args as { op?: unknown } | null)?.op;
          switch (op) {
            case "status": {
              statusArgs.parse(args);
              const status = await videoWatcher.statusNow();
              return textResult(describe(status), { success: true, ...status });
            }
            case "snapshot": {
              const parsed = snapshotArgs.parse(args);
              if (!videoWatcher.listening) {
                throw new ToolExecutionError(describe(videoWatcher.status()));
              }
              const maxAge = parsed.maxAgeMs ?? 1000;
              let latest = await videoWatcher.latest();
              if (!latest || latest.ageMs > maxAge) {
                const frame = await videoWatcher.nextFrame(parsed.waitMs ?? DEFAULT_WAIT_MS);
                if (frame) latest = await videoWatcher.latest();
              }
              if (!latest) {
                throw new ToolExecutionError(`No video frame arrived. ${describe(await videoWatcher.statusNow())}`);
              }
              const image = await frameToPngContent(latest.frame);
              const result = textResult(
                `Frame ${latest.frame.frameNumber ?? "?"}, ${latest.frame.width}x${latest.frame.height}, ${latest.ageMs} ms old.`,
                {
                  success: true,
                  frameNumber: latest.frame.frameNumber,
                  width: latest.frame.width,
                  height: latest.frame.height,
                  ageMs: latest.ageMs,
                  complete: latest.frame.complete,
                },
              );
              return { ...result, content: [...result.content, image] };
            }
            case "start": {
              const parsed = startArgs.parse(args);
              const config = loadConfig();
              const host = new URL(config.baseUrl).hostname;
              const acceptFrom = parsed.anySource === "yes" ? [] : await resolveDeviceAddresses(host).catch(() => []);
              const role = await videoWatcher.start({ port: parsed.port, acceptFrom });
              ctx.logger.info("Video watcher started", { port: parsed.port ?? 11000, acceptFrom, role });
              const started = await videoWatcher.statusNow();
              return textResult(describe(started), { success: true, ...started });
            }
            case "record": {
              const parsed = recordArgs.parse(args);
              if (!videoWatcher.listening) {
                throw new ToolExecutionError(describe(videoWatcher.status()));
              }
              const seconds = parsed.seconds ?? 5;
              const fps = parsed.fps ?? 10;
              const format = parsed.format ?? "gif";
              const dir = process.env[CLIP_DIR_ENV] || join(homeDirectory(), ".c64bridge", "clips");
              const stamp = new Date().toISOString().replace(/[:.]/g, "-");
              const target = format === "gif" ? join(dir, `clip-${stamp}.gif`) : join(dir, `clip-${stamp}`);
              const run = async () => {
                const frames = await videoWatcher.collectFrames(seconds * fps, Math.floor(1000 / fps), seconds * 1000);
                if (frames.length === 0) {
                  throw new ToolExecutionError(`No video frame arrived. ${describe(await videoWatcher.statusNow())}`);
                }
                await mkdir(dir, { recursive: true });
                const files: string[] = [];
                if (format === "gif") {
                  await writeFile(`${target}.part`, encodeGif(frames, (seconds * 100) / frames.length));
                  await rename(`${target}.part`, target);
                  files.push(target);
                } else {
                  await mkdir(target, { recursive: true });
                  for (const [index, frame] of frames.entries()) {
                    const png = await frameToPngContent(frame);
                    const file = join(target, `frame-${String(index).padStart(3, "0")}.png`);
                    await writeFile(file, Buffer.from(png.data, "base64"));
                    files.push(file);
                  }
                }
                return { files, frames: frames.length, width: frames[0]!.width, height: frames[0]!.height };
              };
              if (parsed.background === "yes") {
                run().catch((error: unknown) => ctx.logger.warn("Background recording failed", { error: String(error) }));
                return textResult(
                  `Recording ${seconds} s in the background; the ${format === "gif" ? "file" : "folder"} ${target} appears when it is done.`,
                  { success: true, background: true, format, seconds, fps, files: [target] },
                );
              }
              const done = await run();
              return textResult(
                `Recorded ${done.frames} frame(s) over about ${seconds} s (${done.width}x${done.height}) to ${done.files[0]}${done.files.length > 1 ? ` and ${done.files.length - 1} more` : ""}.`,
                { success: true, format, frames: done.frames, seconds, fps, width: done.width, height: done.height, files: done.files },
              );
            }
            case "stop": {
              stopArgs.parse(args);
              await videoWatcher.stop();
              return textResult("The video watcher stopped listening.", { success: true, ...videoWatcher.status() });
            }
            default:
              throw new ToolValidationError("op must be one of status, snapshot, record, start, stop", { path: "$.op" });
          }
        } catch (error) {
          if (error instanceof ToolError) return toolErrorResult(error);
          return unknownErrorResult(error);
        }
      },
    },
  ],
});
