import test from "#test/runner";
import assert from "#test/assert";
import { createSocket } from "node:dgram";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VideoWatcher,
  startVideoWatchFromEnv,
  videoWatcher,
  VIDEO_LISTEN_ENV,
  VIDEO_SHARE_DIR_ENV,
} from "../src/videoWatch.js";
import { toolRegistry } from "../src/tools/registry/index.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const ctx = () => ({ client: {}, rag: {}, logger, platform: { id: "c64u" }, setPlatform: () => ({}) });

// One video packet of a 4 bpp frame: 8 pixels wide, `lines` lines, every pixel the colour `colour`.
function packet({ sequence = 0, frame = 1, line = 0, lines = 2, last = false, colour = 5, width = 8 }) {
  const header = Buffer.alloc(12);
  header.writeUInt16LE(sequence, 0);
  header.writeUInt16LE(frame, 2);
  header.writeUInt16LE((line & 0x7fff) | (last ? 0x8000 : 0), 4);
  header.writeUInt16LE(width, 6);
  header.writeUInt8(lines, 8);
  header.writeUInt8(4, 9);
  header.writeUInt16LE(0, 10);
  const bytesPerLine = Math.ceil((width * 4) / 8);
  return Buffer.concat([header, Buffer.alloc(bytesPerLine * lines, (colour << 4) | colour)]);
}

function send(port, buffers) {
  const socket = createSocket("udp4");
  return new Promise((resolve, reject) => {
    let remaining = buffers.length;
    for (const buffer of buffers) {
      socket.send(buffer, port, "127.0.0.1", (error) => {
        if (error) reject(error);
        else if (--remaining === 0) { socket.close(); resolve(); }
      });
    }
  });
}

async function until(condition, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return Boolean(await condition());
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withShare(run) {
  const dir = await mkdtemp(join(tmpdir(), "c64bridge-watch-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
}

const oneFrame = (extra = {}) => packet({ lines: 4, last: true, ...extra });

test("WATCH-001 a frame split over two packets is assembled and kept", async () => {
  await withShare(async (shareDir) => {
    const watcher = new VideoWatcher();
    assert.equal(await watcher.start({ port: 0, bindAddress: "127.0.0.1", shareDir }), "owner");
    try {
      const { port } = watcher.status();
      await send(port, [packet({ line: 0, lines: 2 }), packet({ sequence: 1, line: 2, lines: 2, last: true })]);
      assert.ok(await until(async () => (await watcher.latest()) !== undefined), "a frame arrives");
      const { frame, ageMs } = await watcher.latest();
      assert.equal(frame.width, 8);
      assert.equal(frame.height, 4);
      assert.equal(frame.frameNumber, 1);
      assert.ok(ageMs >= 0 && ageMs < 3000);
      assert.equal(frame.pixels[0], 5);
      const status = watcher.status();
      assert.equal(status.listening, true);
      assert.equal(status.role, "owner");
      assert.equal(status.framesCompleted, 1);
      assert.equal(status.packets, 2);
    } finally {
      await watcher.stop();
    }
    assert.equal(watcher.status().listening, false);
  });
});

test("WATCH-002 packets from another sender are counted and named, not used", async () => {
  await withShare(async (shareDir) => {
    const watcher = new VideoWatcher();
    await watcher.start({ port: 0, bindAddress: "127.0.0.1", acceptFrom: ["10.9.9.9"], shareDir });
    try {
      await send(watcher.status().port, [oneFrame()]);
      assert.ok(await until(() => watcher.status().rejectedPackets === 1));
      assert.equal(await watcher.latest(), undefined);
      assert.equal(watcher.status().lastRejectedFrom, "127.0.0.1");
      assert.equal(watcher.status().packets, 0);
    } finally {
      await watcher.stop();
    }
  });
});

test("WATCH-003 garbage datagrams are ignored and counted", async () => {
  await withShare(async (shareDir) => {
    const watcher = new VideoWatcher();
    await watcher.start({ port: 0, bindAddress: "127.0.0.1", shareDir });
    try {
      await send(watcher.status().port, [Buffer.from("not a video packet at all")]);
      assert.ok(await until(() => watcher.status().ignoredPackets === 1));
      assert.equal(await watcher.latest(), undefined);
    } finally {
      await watcher.stop();
    }
  });
});

test("WATCH-004 nextFrame resolves on the next completed frame and times out otherwise", async () => {
  await withShare(async (shareDir) => {
    const watcher = new VideoWatcher();
    await watcher.start({ port: 0, bindAddress: "127.0.0.1", shareDir });
    try {
      assert.equal(await watcher.nextFrame(50), undefined);
      const waiting = watcher.nextFrame(3000);
      await send(watcher.status().port, [oneFrame({ frame: 7 })]);
      assert.equal((await waiting)?.frameNumber, 7);
    } finally {
      await watcher.stop();
    }
  });
});

test("WATCH-005 the environment variable starts the watcher, and bad values do not", async () => {
  await withShare(async (shareDir) => {
    const watcher = new VideoWatcher();
    try {
      assert.equal(await startVideoWatchFromEnv({}, "127.0.0.1", watcher), undefined);
      assert.match(await startVideoWatchFromEnv({ [VIDEO_LISTEN_ENV]: "abc" }, "127.0.0.1", watcher), /not a port/);
      assert.match(await startVideoWatchFromEnv({ [VIDEO_LISTEN_ENV]: "0" }, "127.0.0.1", watcher), /not a port/);
      assert.equal(watcher.listening, false);
      assert.match(
        await startVideoWatchFromEnv({ [VIDEO_LISTEN_ENV]: "47311", C64BRIDGE_VIDEO_BIND: "127.0.0.1", [VIDEO_SHARE_DIR_ENV]: shareDir }, "127.0.0.1", watcher),
        /listening on UDP 47311/,
      );
      assert.equal(watcher.currentRole, "owner");
      const second = new VideoWatcher();
      try {
        assert.match(
          await startVideoWatchFromEnv({ [VIDEO_LISTEN_ENV]: "47311", C64BRIDGE_VIDEO_BIND: "127.0.0.1", [VIDEO_SHARE_DIR_ENV]: shareDir }, "127.0.0.1", second),
          /belongs to another c64bridge server/,
        );
        assert.equal(second.currentRole, "follower");
      } finally {
        await second.stop();
      }
    } finally {
      await watcher.stop();
    }
  });
});

test("WATCH-006 the c64_watch tool reports status and returns a PNG snapshot", async () => {
  await withShare(async (shareDir) => {
    const saved = process.env[VIDEO_SHARE_DIR_ENV];
    process.env[VIDEO_SHARE_DIR_ENV] = shareDir;
    await videoWatcher.start({ port: 0, bindAddress: "127.0.0.1" });
    try {
      const status = await toolRegistry.invoke("c64_watch", { op: "status" }, ctx());
      assert.notEqual(status.isError, true);
      assert.match(JSON.stringify(status), /Listening on UDP/);

      const empty = await toolRegistry.invoke("c64_watch", { op: "snapshot", waitMs: 50 }, ctx());
      assert.equal(empty.isError, true);
      assert.match(JSON.stringify(empty), /No video frame arrived/);

      const pending = toolRegistry.invoke("c64_watch", { op: "snapshot", waitMs: 3000 }, ctx());
      await sleep(50);
      await send(videoWatcher.status().port, [oneFrame()]);
      const shot = await pending;
      assert.notEqual(shot.isError, true, JSON.stringify(shot).slice(0, 300));
      const image = shot.content.find((entry) => entry.type === "image");
      assert.ok(image, "an image block");
      assert.equal(image.mimeType, "image/png");
      assert.ok(Buffer.from(image.data, "base64").subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
    } finally {
      await videoWatcher.stop();
      if (saved === undefined) delete process.env[VIDEO_SHARE_DIR_ENV];
      else process.env[VIDEO_SHARE_DIR_ENV] = saved;
    }
    const off = await toolRegistry.invoke("c64_watch", { op: "snapshot", waitMs: 0 }, ctx());
    assert.equal(off.isError, true);
    assert.match(JSON.stringify(off), /not listening/);
  });
});

test("WATCH-007 a second watcher on the same port follows the owner and sees its frames", async () => {
  await withShare(async (shareDir) => {
    const owner = new VideoWatcher();
    const follower = new VideoWatcher();
    assert.equal(await owner.start({ port: 0, bindAddress: "127.0.0.1", shareDir }), "owner");
    const port = owner.status().port;
    try {
      assert.equal(await follower.start({ port, bindAddress: "127.0.0.1", shareDir }), "follower");
      assert.equal(follower.listening, true);
      await send(port, [oneFrame({ frame: 9, colour: 6 })]);
      assert.ok(await until(async () => (await follower.latest()) !== undefined), "the follower gets the frame");
      const { frame } = await follower.latest();
      assert.equal(frame.frameNumber, 9);
      assert.equal(frame.width, 8);
      assert.equal(frame.height, 4);
      assert.equal(frame.pixels[0], 6);
      const status = await follower.statusNow();
      assert.equal(status.role, "follower");
      assert.equal(status.ownerPid, process.pid);
      assert.equal(status.framesCompleted, 1);
      assert.ok(status.lastFrameAgeMs !== null && status.lastFrameAgeMs < 3000);
    } finally {
      await follower.stop();
      await owner.stop();
    }
  });
});

test("WATCH-008 a follower waits for the next frame the owner shares", async () => {
  await withShare(async (shareDir) => {
    const owner = new VideoWatcher();
    const follower = new VideoWatcher();
    await owner.start({ port: 0, bindAddress: "127.0.0.1", shareDir });
    const port = owner.status().port;
    try {
      await follower.start({ port, bindAddress: "127.0.0.1", shareDir });
      await send(port, [oneFrame({ frame: 1 })]);
      assert.ok(await until(async () => (await follower.latest()) !== undefined));
      assert.equal(await follower.nextFrame(150), undefined, "nothing new in that time");
      const waiting = follower.nextFrame(3000);
      await sleep(350); // the owner shares at most every 250 ms
      await send(port, [oneFrame({ frame: 2 })]);
      assert.equal((await waiting)?.frameNumber, 2);
    } finally {
      await follower.stop();
      await owner.stop();
    }
  });
});

test("WATCH-009 a follower takes the port over when the owner is gone", async () => {
  await withShare(async (shareDir) => {
    const owner = new VideoWatcher();
    await owner.start({ port: 0, bindAddress: "127.0.0.1", shareDir });
    const port = owner.status().port;
    const follower = new VideoWatcher();
    try {
      await follower.start({ port, bindAddress: "127.0.0.1", shareDir, now: () => Date.now() + 60_000 });
      assert.equal(follower.currentRole, "follower");
      await follower.refresh();
      assert.equal(follower.currentRole, "follower", "the owner still has the port: no takeover");
      await owner.stop();
      await follower.refresh();
      assert.equal(follower.currentRole, "owner", "the shared frame is stale and the port is free");
      await send(port, [oneFrame({ frame: 5 })]);
      assert.ok(await until(async () => (await follower.latest()) !== undefined));
      assert.equal((await follower.latest()).frame.frameNumber, 5);
    } finally {
      await follower.stop();
      await owner.stop();
    }
  });
});

test("WATCH-010 record saves a GIF clip and a PNG sequence from the watcher", async () => {
  await withShare(async (shareDir) => {
    const saved = { share: process.env[VIDEO_SHARE_DIR_ENV], clips: process.env.C64BRIDGE_CLIP_DIR };
    process.env[VIDEO_SHARE_DIR_ENV] = shareDir;
    process.env.C64BRIDGE_CLIP_DIR = join(shareDir, "clips");
    await videoWatcher.start({ port: 0, bindAddress: "127.0.0.1" });
    const port = videoWatcher.status().port;
    let frameNo = 0;
    const feeder = setInterval(() => { frameNo += 1; send(port, [oneFrame({ frame: frameNo, colour: frameNo % 16 })]).catch(() => {}); }, 20);
    try {
      const gif = await toolRegistry.invoke("c64_watch", { op: "record", seconds: 1, fps: 10 }, ctx());
      assert.notEqual(gif.isError, true, JSON.stringify(gif).slice(0, 300));
      const meta = gif.structuredContent?.data ?? gif.metadata ?? {};
      assert.match(JSON.stringify(gif), /Recorded \d+ frame/);
      const { readFile } = await import("node:fs/promises");
      const file = (meta.files ?? [])[0];
      assert.ok(file && file.endsWith(".gif"), "a gif path is reported");
      const bytes = await readFile(file);
      assert.equal(bytes.subarray(0, 6).toString("latin1"), "GIF89a");
      const started = Date.now();
      const bg = await toolRegistry.invoke("c64_watch", { op: "record", seconds: 1, fps: 10, background: "yes" }, ctx());
      assert.notEqual(bg.isError, true);
      assert.ok(Date.now() - started < 500, "background record returns at once");
      const bgFile = (bg.structuredContent?.data ?? bg.metadata).files[0];
      assert.ok(await until(async () => readFile(bgFile).then(() => true, () => false), 4000), "the clip appears when done");
      assert.equal((await readFile(bgFile)).subarray(0, 6).toString("latin1"), "GIF89a");
      const png = await toolRegistry.invoke("c64_watch", { op: "record", seconds: 1, fps: 5, format: "png" }, ctx());
      assert.notEqual(png.isError, true);
      assert.ok(((png.structuredContent?.data ?? png.metadata)?.files ?? []).length >= 2, "several PNG files");
    } finally {
      clearInterval(feeder);
      await videoWatcher.stop();
      for (const [key, value] of [[VIDEO_SHARE_DIR_ENV, saved.share], ["C64BRIDGE_CLIP_DIR", saved.clips]]) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});

test("WATCH-011 capture_frame uses the watcher's frames when it is listening", async () => {
  await withShare(async (shareDir) => {
    const saved = process.env[VIDEO_SHARE_DIR_ENV];
    process.env[VIDEO_SHARE_DIR_ENV] = shareDir;
    await videoWatcher.start({ port: 0, bindAddress: "127.0.0.1" });
    const port = videoWatcher.status().port;
    let frameNo = 0;
    const feeder = setInterval(() => { frameNo += 1; send(port, [oneFrame({ frame: frameNo })]).catch(() => {}); }, 20);
    const failingClient = { captureFrames: async () => { throw new Error("must not bind its own port"); } };
    try {
      const result = await toolRegistry.invoke("c64_graphics", { op: "capture_frame", count: 2, format: "png" }, { ...ctx(), client: failingClient });
      assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 300));
      assert.match(JSON.stringify(result), /"backend":\s*"watcher"/);
      assert.equal(result.content.filter((entry) => entry.type === "image").length, 2);
    } finally {
      clearInterval(feeder);
      await videoWatcher.stop();
      if (saved === undefined) delete process.env[VIDEO_SHARE_DIR_ENV]; else process.env[VIDEO_SHARE_DIR_ENV] = saved;
    }
  });
});
