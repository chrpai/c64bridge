import { createSocket, type Socket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_VIDEO_STREAM_PORT,
  VideoFrameAssembler,
  parseVideoPacket,
  type CapturedFrame,
} from "./streamCapture.js";
import { homeDirectory } from "./hostPaths.js";

/** Port to listen on for the device's video stream. Unset: no watcher starts by itself. */
export const VIDEO_LISTEN_ENV = "C64BRIDGE_VIDEO_LISTEN";
/** Optional local address to bind (default: all interfaces). */
export const VIDEO_LISTEN_BIND_ENV = "C64BRIDGE_VIDEO_BIND";
/** Folder where the server that listens shares its newest frame with other c64bridge servers. */
export const VIDEO_SHARE_DIR_ENV = "C64BRIDGE_VIDEO_SHARE_DIR";

/** A shared frame older than this (ms) is not trusted to come from a live listener. */
const SHARE_STALE_MS = 4000;
/** The listener writes the shared frame at most this often (ms). */
const SHARE_EVERY_MS = 250;

export type WatchRole = "owner" | "follower";

export interface WatchStatus {
  /** True when frames can be had: this server listens (owner) or reads another's frames (follower). */
  readonly listening: boolean;
  readonly role: WatchRole | null;
  readonly ownerPid: number | null;
  readonly port: number | null;
  readonly bind: string | null;
  readonly acceptedFrom: readonly string[];
  readonly packets: number;
  readonly ignoredPackets: number;
  readonly rejectedPackets: number;
  readonly lastRejectedFrom: string | null;
  readonly framesCompleted: number;
  readonly lastFrameNumber: number | null;
  readonly lastFrameAgeMs: number | null;
  readonly lastPacketAgeMs: number | null;
  readonly error: string | null;
}

export interface WatchOptions {
  readonly port?: number;
  readonly bindAddress?: string;
  /** Source addresses to accept. Empty or missing: accept packets from anywhere (and report the sender). */
  readonly acceptFrom?: readonly string[];
  /** Where the listener shares its frames (default ~/.c64bridge/video). */
  readonly shareDir?: string;
  readonly now?: () => number;
}

interface SharedMeta {
  pid: number;
  port: number;
  bind: string;
  acceptedFrom: string[];
  writtenAt: number;
  packets: number;
  ignoredPackets: number;
  rejectedPackets: number;
  lastRejectedFrom: string | null;
  framesCompleted: number;
  lastPacketAt: number;
  frame: null | {
    frameNumber: number | null;
    width: number;
    height: number;
    bitsPerPixel: number;
    complete: boolean;
    at: number;
    pixelsLength: number;
  };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Listens for the Ultimate's UDP video stream and keeps the most recent complete frame. It never
 * talks to the device: the device is set (once, by hand or by c64_stream start) to stream to this
 * computer, and this only receives.
 *
 * Only one process can own the UDP port. MCP clients often start several c64bridge servers, so the
 * one that gets the port (the owner) also writes its newest frame to a shared folder and every
 * other server (a follower) reads it from there. A follower takes over the port when the owner is
 * gone.
 */
export class VideoWatcher {
  private socket: Socket | undefined;
  private role: WatchRole | undefined;
  private assembler = new VideoFrameAssembler(4096);
  private frame: CapturedFrame | undefined;
  private frameAt = 0;
  private lastPacketAt = 0;
  private waiters: Array<(frame: CapturedFrame) => void> = [];
  private accept: string[] = [];
  private port: number | null = null;
  private bind: string | null = null;
  private bindAddress: string | undefined;
  private shareDir = "";
  private packets = 0;
  private ignored = 0;
  private rejected = 0;
  private lastRejectedFrom: string | null = null;
  private frames = 0;
  private error: string | null = null;
  private lastShareAt = 0;
  private sharedFrameAt = 0;
  private sharing: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** True when frames can be had, from the socket or from the owner's shared frames. */
  get listening(): boolean {
    return this.role !== undefined;
  }

  get currentRole(): WatchRole | undefined {
    return this.role;
  }

  /** Becomes the owner when the port is free, otherwise a follower of whoever has it. */
  async start(options: WatchOptions = {}): Promise<WatchRole> {
    await this.stop();
    if (options.now) this.now = options.now;
    const port = options.port ?? DEFAULT_VIDEO_STREAM_PORT;
    this.assembler = new VideoFrameAssembler(4096);
    this.packets = this.ignored = this.rejected = this.frames = 0;
    this.lastPacketAt = 0;
    this.frameAt = 0;
    this.sharedFrameAt = 0;
    this.lastShareAt = 0;
    this.lastRejectedFrom = null;
    this.frame = undefined;
    this.error = null;
    this.accept = [...(options.acceptFrom ?? [])];
    this.bindAddress = options.bindAddress;
    this.shareDir = options.shareDir ?? process.env[VIDEO_SHARE_DIR_ENV] ?? join(homeDirectory(), ".c64bridge", "video");
    this.port = port;
    this.bind = options.bindAddress ?? "0.0.0.0";
    if (await this.tryBind(port)) {
      this.role = "owner";
    } else {
      this.role = "follower";
    }
    return this.role;
  }

  /** Binds the socket; false when the port is taken. */
  private async tryBind(port: number): Promise<boolean> {
    const socket = createSocket({ type: "udp4", reuseAddr: false });
    socket.on("message", (message, remote) => this.onMessage(message, remote.address));
    socket.on("error", (error) => {
      this.error = error.message;
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("error", reject);
        socket.bind(port, this.bindAddress, () => {
          socket.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      socket.close();
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return false;
      throw error;
    }
    socket.unref();
    this.socket = socket;
    const address = socket.address();
    this.port = typeof address === "object" ? address.port : port;
    this.timer = setInterval(() => void this.share(), 1000);
    this.timer.unref();
    return true;
  }

  async stop(): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    this.role = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.waiters = [];
    await this.sharing; // let a write in flight finish
    if (!socket) return;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }

  /** A follower whose owner is gone becomes the owner. Cheap when nothing changed. */
  async refresh(): Promise<void> {
    if (this.role !== "follower" || this.port === null) return;
    const meta = await this.readMeta();
    const stale = !meta || !pidAlive(meta.pid) || this.now() - meta.writtenAt > SHARE_STALE_MS;
    if (!stale) return;
    if (await this.tryBind(this.port)) this.role = "owner";
  }

  async statusNow(): Promise<WatchStatus> {
    await this.refresh();
    if (this.role !== "follower") return this.status();
    const meta = await this.readMeta();
    const now = this.now();
    return {
      listening: true,
      role: "follower",
      ownerPid: meta?.pid ?? null,
      port: this.port,
      bind: this.bind,
      acceptedFrom: meta?.acceptedFrom ?? this.accept,
      packets: meta?.packets ?? 0,
      ignoredPackets: meta?.ignoredPackets ?? 0,
      rejectedPackets: meta?.rejectedPackets ?? 0,
      lastRejectedFrom: meta?.lastRejectedFrom ?? null,
      framesCompleted: meta?.framesCompleted ?? 0,
      lastFrameNumber: meta?.frame?.frameNumber ?? null,
      lastFrameAgeMs: meta?.frame ? now - meta.frame.at : null,
      lastPacketAgeMs: meta && meta.lastPacketAt > 0 ? now - meta.lastPacketAt : null,
      error: meta ? null : "The server that listens has not shared anything yet.",
    };
  }

  /** The owner's own counters. Followers: use statusNow. */
  status(): WatchStatus {
    const now = this.now();
    return {
      listening: this.listening,
      role: this.role ?? null,
      ownerPid: this.role === "owner" ? process.pid : null,
      port: this.listening ? this.port : null,
      bind: this.listening ? this.bind : null,
      acceptedFrom: this.accept,
      packets: this.packets,
      ignoredPackets: this.ignored,
      rejectedPackets: this.rejected,
      lastRejectedFrom: this.lastRejectedFrom,
      framesCompleted: this.frames,
      lastFrameNumber: this.frame?.frameNumber ?? null,
      lastFrameAgeMs: this.frame ? now - this.frameAt : null,
      lastPacketAgeMs: this.lastPacketAt > 0 ? now - this.lastPacketAt : null,
      error: this.error,
    };
  }

  /** The newest complete frame and how old it is, or undefined when none arrived. */
  async latest(): Promise<{ readonly frame: CapturedFrame; readonly ageMs: number } | undefined> {
    await this.refresh();
    if (this.role === "owner") {
      return this.frame ? { frame: this.frame, ageMs: this.now() - this.frameAt } : undefined;
    }
    if (this.role !== "follower") return undefined;
    const meta = await this.readMeta();
    if (!meta?.frame) return undefined;
    try {
      const bin = await readFile(join(this.shareDir, `frame-${this.port}.bin`));
      if (bin.length !== meta.frame.pixelsLength) return undefined; // caught between two writes
      return {
        frame: {
          frameNumber: meta.frame.frameNumber,
          width: meta.frame.width,
          height: meta.frame.height,
          bitsPerPixel: meta.frame.bitsPerPixel,
          pixels: new Uint8Array(bin),
          complete: meta.frame.complete,
        },
        ageMs: this.now() - meta.frame.at,
      };
    } catch {
      return undefined;
    }
  }

  /** Resolves with a frame completed after this call, or undefined after `timeoutMs`. */
  /** Gathers up to `count` distinct frames (at least `spacingMs` apart), giving up after `timeoutMs`. */
  async collectFrames(count: number, spacingMs: number, timeoutMs: number): Promise<CapturedFrame[]> {
    const frames: CapturedFrame[] = [];
    const end = Date.now() + timeoutMs;
    let lastNumber: number | null | undefined;
    let lastAt = 0;
    while (frames.length < count && Date.now() < end) {
      const latest = await this.latest();
      const frame = latest?.frame;
      if (latest && frame && latest.ageMs < 1500 && Date.now() - lastAt >= spacingMs && frame.frameNumber !== lastNumber) {
        frames.push({ ...frame, pixels: Uint8Array.from(frame.pixels) });
        lastNumber = frame.frameNumber;
        lastAt = Date.now();
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(10, Math.min(spacingMs / 2, 60))));
    }
    return frames;
  }

  async nextFrame(timeoutMs: number): Promise<CapturedFrame | undefined> {
    const started = this.now();
    if (this.role === "owner") {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.waiters = this.waiters.filter((waiter) => waiter !== done);
          resolve(undefined);
        }, timeoutMs);
        const done = (frame: CapturedFrame) => {
          clearTimeout(timer);
          resolve(frame);
        };
        this.waiters.push(done);
      });
    }
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const latest = await this.latest();
      if (latest && this.now() - latest.ageMs >= started) return latest.frame;
      if ((this.role as WatchRole | undefined) === "owner") return this.nextFrame(Math.max(0, end - Date.now()));
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return undefined;
  }

  private onMessage(message: Buffer, from: string): void {
    const source = from.replace(/^::ffff:/i, "");
    if (this.accept.length > 0 && !this.accept.includes(source)) {
      this.rejected += 1;
      this.lastRejectedFrom = source;
      return;
    }
    this.lastPacketAt = this.now();
    let packet;
    try {
      packet = parseVideoPacket(Buffer.from(message));
    } catch {
      this.ignored += 1;
      return;
    }
    this.packets += 1;
    try {
      const assembled = this.assembler.add(packet);
      if (!assembled) return;
      this.frame = assembled.frame;
      this.frameAt = this.now();
      this.frames += 1;
      const waiting = this.waiters.splice(0);
      for (const waiter of waiting) waiter(assembled.frame);
      if (this.now() - this.lastShareAt >= SHARE_EVERY_MS) void this.share();
    } catch {
      this.ignored += 1;
    }
  }

  /** Writes the shared files (owner only): the newest frame if it changed, and always the counters. */
  private share(): Promise<void> {
    if (this.role !== "owner" || this.port === null) return Promise.resolve();
    this.lastShareAt = this.now();
    const frame = this.frame;
    const frameAt = this.frameAt;
    const writeFrame = frame !== undefined && frameAt !== this.sharedFrameAt;
    const port = this.port;
    this.sharing = this.sharing.then(async () => {
      try {
        await mkdir(this.shareDir, { recursive: true });
        if (writeFrame && frame) {
          const tmp = join(this.shareDir, `frame-${port}.bin.${process.pid}.tmp`);
          await writeFile(tmp, frame.pixels);
          await rename(tmp, join(this.shareDir, `frame-${port}.bin`));
          this.sharedFrameAt = frameAt;
        }
        const meta: SharedMeta = {
          pid: process.pid,
          port,
          bind: this.bind ?? "0.0.0.0",
          acceptedFrom: this.accept,
          writtenAt: this.now(),
          packets: this.packets,
          ignoredPackets: this.ignored,
          rejectedPackets: this.rejected,
          lastRejectedFrom: this.lastRejectedFrom,
          framesCompleted: this.frames,
          lastPacketAt: this.lastPacketAt,
          frame: frame
            ? {
                frameNumber: frame.frameNumber,
                width: frame.width,
                height: frame.height,
                bitsPerPixel: frame.bitsPerPixel,
                complete: frame.complete,
                at: this.sharedFrameAt || frameAt,
                pixelsLength: frame.pixels.length,
              }
            : null,
        };
        const tmpMeta = join(this.shareDir, `frame-${port}.json.${process.pid}.tmp`);
        await writeFile(tmpMeta, JSON.stringify(meta));
        await rename(tmpMeta, join(this.shareDir, `frame-${port}.json`));
      } catch {
        // sharing is best effort: the owner's own snapshots do not depend on it
      }
    });
    return this.sharing;
  }

  private async readMeta(): Promise<SharedMeta | undefined> {
    try {
      const text = await readFile(join(this.shareDir, `frame-${this.port}.json`), "utf8");
      return JSON.parse(text) as SharedMeta;
    } catch {
      return undefined;
    }
  }
}

export const videoWatcher = new VideoWatcher();

/** IPv4 addresses of a device host name, for the source filter. */
export async function resolveDeviceAddresses(host: string): Promise<string[]> {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return [host];
  const resolved = await lookup(host, { all: true, family: 4 });
  return resolved.map((entry) => entry.address);
}

/** Starts the watcher when C64BRIDGE_VIDEO_LISTEN names a port. Never throws; returns a note. */
export async function startVideoWatchFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deviceHost?: string,
  watcher: VideoWatcher = videoWatcher,
): Promise<string | undefined> {
  const raw = env[VIDEO_LISTEN_ENV];
  if (raw === undefined || raw.trim() === "") return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return `${VIDEO_LISTEN_ENV}=${raw} is not a port (1-65535); the video watcher is off.`;
  }
  try {
    let acceptFrom: string[] = [];
    if (deviceHost && env.C64BRIDGE_VIDEO_ANY_SOURCE !== "1") {
      try {
        acceptFrom = await resolveDeviceAddresses(deviceHost);
      } catch {
        acceptFrom = [];
      }
    }
    const role = await watcher.start({
      port,
      bindAddress: env[VIDEO_LISTEN_BIND_ENV] || undefined,
      acceptFrom,
      shareDir: env[VIDEO_SHARE_DIR_ENV] || undefined,
    });
    return role === "owner"
      ? `Video watcher listening on UDP ${port}${acceptFrom.length > 0 ? ` for ${acceptFrom.join(", ")}` : " (any sender)"}.`
      : `UDP ${port} belongs to another c64bridge server; this one reads its shared frames and takes the port over if that server goes away.`;
  } catch (error) {
    return `Video watcher could not listen on UDP ${port}: ${error instanceof Error ? error.message : String(error)}`;
  }
}
