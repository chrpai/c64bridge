import test from "#test/runner";
import assert from "#test/assert";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolRegistry } from "../src/tools/registry/index.js";
import { __resetConfigCacheForTests } from "../src/config.js";
import { parsePasv, FtpClient } from "../src/tools/ftp.js";
import { getDeployRoots, isUnderRoot, planDeploy, DEPLOY_ROOTS_ENV } from "../src/tools/deploy.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const ctx = () => ({ client: {}, rag: {}, logger, platform: { id: "c64u" }, setPlatform: () => ({}) });

function tempTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-"));
  fs.mkdirSync(path.join(dir, "menu"));
  fs.writeFileSync(path.join(dir, "readme.md"), "hello");
  fs.writeFileSync(path.join(dir, "menu", "cached.asc"), "[main]\nline");
  fs.writeFileSync(path.join(dir, ".hidden"), "x");
  return dir;
}

// A tiny FTP server: records MKD names and STOR names with their data.
function startFtp(options = {}) {
  const log = { mkd: [], stor: [], commands: [] };
  const server = net.createServer((control) => {
    control.setEncoding("latin1");
    let dataServer;
    let dataSocket;
    let chunks = [];
    let storName;
    let cwd = "/";
    control.write("220 mock ready\r\n");
    let pending = "";
    control.on("data", (chunk) => {
      pending += chunk;
      let index;
      while ((index = pending.indexOf("\r\n")) >= 0) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 2);
        log.commands.push(line);
        const [command, ...rest] = line.split(" ");
        const argument = rest.join(" ");
        switch (command) {
          case "USER": control.write(options.needPassword ? "331 password\r\n" : "230 ok\r\n"); break;
          case "PASS": log.password = argument; control.write("230 ok\r\n"); break;
          case "TYPE": control.write("200 binary\r\n"); break;
          case "CWD":
            if ((options.existing ?? []).includes(argument) || log.mkd.includes(argument) || argument === "/") { cwd = argument; control.write("250 ok\r\n"); }
            else control.write("550 no such folder\r\n");
            break;
          case "MKD":
            if (options.refuseMkd) { control.write("553 not taken\r\n"); break; }
            log.mkd.push(argument);
            control.write(`257 "${argument}"\r\n`);
            break;
          case "PASV": {
            chunks = [];
            dataServer = net.createServer((socket) => {
              dataSocket = socket;
              socket.on("data", (data) => chunks.push(Buffer.from(data)));
              socket.on("end", () => {
                log.stor.push({ name: storName, data: Buffer.concat(chunks) });
                control.write(options.failStore ? "451 disk full\r\n" : "226 done\r\n");
                dataServer.close();
              });
            });
            dataServer.listen(0, "127.0.0.1", () => {
              const port = dataServer.address().port;
              control.write(`227 Entering Passive Mode (10,9,8,7,${port >> 8},${port & 255})\r\n`);
            });
            break;
          }
          case "STOR": storName = `${cwd === "/" ? "" : cwd}/${argument}`; control.write("150 go\r\n"); break;
          case "QUIT": control.write("221 bye\r\n"); control.end(); break;
          default: control.write("502 no\r\n");
        }
      }
    });
    control.on("close", () => { dataSocket?.destroy(); dataServer?.close(); });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, log, port: server.address().port })));
}

function withEnv(values, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  __resetConfigCacheForTests();
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    __resetConfigCacheForTests();
  };
  return Promise.resolve().then(fn).finally(restore);
}

test("DEPLOY-001 PASV reply gives the data port", () => {
  assert.equal(parsePasv("Entering Passive Mode (192,168,1,64,19,136)"), 19 * 256 + 136);
  assert.throws(() => parsePasv("nothing here"));
});

test("DEPLOY-002 deploy roots are normalised and paths are checked case-insensitively", () => {
  assert.deepEqual(getDeployRoots({ [DEPLOY_ROOTS_ENV]: " /sd/u64bbs/ , usb0/x " }), ["/sd/u64bbs", "/usb0/x"]);
  assert.deepEqual(getDeployRoots({}), []);
  assert.deepEqual(getDeployRoots({ [DEPLOY_ROOTS_ENV]: "/" }), []);
  const roots = ["/sd/u64bbs"];
  assert.equal(isUnderRoot("/SD/U64BBS", roots), true);
  assert.equal(isUnderRoot("/sd/u64bbs/SYSTEXT/MENU", roots), true);
  assert.equal(isUnderRoot("/sd/u64bbs2", roots), false);
  assert.equal(isUnderRoot("/sd", roots), false);
});

test("DEPLOY-003 plan lists files, skips dot names, upper-cases on request", async () => {
  const dir = tempTree();
  const plan = await planDeploy(dir, "/sd/u64bbs", true);
  assert.deepEqual(plan.files.map((entry) => entry.remote), ["/sd/u64bbs/MENU/CACHED.ASC", "/sd/u64bbs/README.MD"]);
  assert.deepEqual(plan.directories, ["/sd/u64bbs", "/sd/u64bbs/MENU"]);
  assert.equal(plan.totalBytes, 5 + 11);
  const single = await planDeploy(path.join(dir, "readme.md"), "/sd/u64bbs", false);
  assert.deepEqual(single.files.map((entry) => entry.remote), ["/sd/u64bbs/readme.md"]);
});

test("DEPLOY-004 FTP client stores a file and creates folders", async () => {
  const { server, log, port } = await startFtp({ needPassword: true, existing: ["/sd"] });
  try {
    const client = new FtpClient({ host: "127.0.0.1", port, password: "secret", timeoutMs: 3000 });
    await client.connect();
    await client.mkdir("/sd");
    await client.mkdir("/sd/u64bbs");
    await client.store("/sd/u64bbs/A.BIN", Buffer.from([0, 1, 2, 255]));
    await client.quit();
    assert.equal(log.password, "secret");
    assert.deepEqual(log.mkd, ["/sd/u64bbs"]);
    assert.equal(log.stor.length, 1);
    assert.equal(log.stor[0].name, "/sd/u64bbs/A.BIN");
    assert.deepEqual([...log.stor[0].data], [0, 1, 2, 255]);
  } finally {
    server.close();
  }
});

test("DEPLOY-005 a failed transfer is reported, not hidden", async () => {
  const { server, port } = await startFtp({ failStore: true });
  try {
    const client = new FtpClient({ host: "127.0.0.1", port, timeoutMs: 3000 });
    await client.connect();
    await assert.rejects(() => client.store("/x", Buffer.from("a")), /451/);
    await client.quit();
  } finally {
    server.close();
  }
});

test("DEPLOY-006 the tool refuses without roots and outside them", async () => {
  const dir = tempTree();
  await withEnv({ [DEPLOY_ROOTS_ENV]: undefined }, async () => {
    const result = await toolRegistry.invoke("c64_deploy", { localPath: dir, remotePath: "/sd/u64bbs" }, ctx());
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /switched off/);
  });
  await withEnv({ [DEPLOY_ROOTS_ENV]: "/sd/u64bbs" }, async () => {
    for (const remotePath of ["/sd", "/usb0/x", "/sd/u64bbs/../x", "/sd/u64bbsx"]) {
      const result = await toolRegistry.invoke("c64_deploy", { localPath: dir, remotePath }, ctx());
      assert.equal(result.isError, true, remotePath);
    }
    const dry = await toolRegistry.invoke("c64_deploy", { localPath: dir, remotePath: "/sd/u64bbs/SYSTEXT", uppercase: true, dryRun: true }, ctx());
    assert.notEqual(dry.isError, true);
    assert.match(JSON.stringify(dry), /2 file\(s\)/);
  });
});

test("DEPLOY-007 the tool uploads a folder to the mock server", async () => {
  const dir = tempTree();
  const { server, log, port } = await startFtp({ existing: ["/sd/u64bbs"] });
  try {
    await withEnv({
      [DEPLOY_ROOTS_ENV]: "/sd/u64bbs",
      C64U_HOST: "127.0.0.1",
      C64U_FTP_PORT: String(port),
    }, async () => {
      const result = await toolRegistry.invoke("c64_deploy", { localPath: dir, remotePath: "/sd/u64bbs", uppercase: true }, ctx());
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(log.mkd, ["/sd/u64bbs/MENU"]);
      assert.deepEqual(log.stor.map((entry) => entry.name), ["/sd/u64bbs/MENU/CACHED.ASC", "/sd/u64bbs/README.MD"]);
      assert.equal(log.stor[1].data.toString(), "hello");
    });
  } finally {
    server.close();
  }
});

test("DEPLOY-008 an existing folder needs no MKD, and a refused MKD names the command", async () => {
  const { server, log, port } = await startFtp({ existing: ["/sd", "/sd/u64bbs"], refuseMkd: true });
  try {
    const client = new FtpClient({ host: "127.0.0.1", port, timeoutMs: 3000 });
    await client.connect();
    await client.mkdir("/sd/u64bbs");
    await client.store("/sd/u64bbs/B.BIN", Buffer.from("b"));
    assert.equal(log.stor[0].name, "/sd/u64bbs/B.BIN");
    assert.ok(log.commands.includes("STOR B.BIN"), "STOR carries the bare name");
    await assert.rejects(() => client.mkdir("/sd/u64bbs/NEW"), /to "MKD \/sd\/u64bbs\/NEW": 553/);
    await client.quit();
  } finally {
    server.close();
  }
});
