import net from "node:net";

/**
 * A deliberately small FTP client for the Ultimate's FTP server: login, binary STOR over a
 * passive data connection, and MKD. It needs no dependency. The data connection always goes to
 * the host of the control connection, whatever address the PASV reply names.
 */

export interface FtpOptions {
  readonly host: string;
  readonly port?: number;
  readonly user?: string;
  readonly password?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface FtpReply {
  readonly code: number;
  readonly text: string;
}

export class FtpError extends Error {
  constructor(message: string, readonly reply?: FtpReply) {
    super(message);
    this.name = "FtpError";
  }
}

export function parsePasv(text: string): number {
  const match = /(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3})/.exec(text);
  if (!match) throw new FtpError(`Unparsable PASV reply: ${text}`);
  const hi = Number(match[5]);
  const lo = Number(match[6]);
  if (hi > 255 || lo > 255) throw new FtpError(`Invalid PASV port in reply: ${text}`);
  return hi * 256 + lo;
}

export class FtpClient {
  private socket: net.Socket | undefined;
  private buffer = "";
  private readonly waiting: Array<{ resolve: (reply: FtpReply) => void; reject: (error: Error) => void }> = [];
  private readonly replies: FtpReply[] = [];
  private lines: string[] = [];
  private failure: Error | undefined;
  private lastCommand = "";
  private readonly timeoutMs: number;

  constructor(private readonly options: FtpOptions) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async connect(): Promise<void> {
    const socket = net.createConnection({ host: this.options.host, port: this.options.port ?? 21 });
    this.socket = socket;
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new FtpError("FTP control connection closed")));
    this.options.signal?.addEventListener("abort", () => this.fail(new FtpError("FTP transfer cancelled")), { once: true });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new FtpError(`FTP connect to ${this.options.host} timed out`)), this.timeoutMs);
      socket.once("connect", () => { clearTimeout(timer); resolve(); });
      socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    this.expect(await this.read(), [220]);
    const user = this.options.user ?? "anonymous";
    const reply = await this.command(`USER ${user}`);
    if (reply.code === 331) {
      this.expect(await this.command(`PASS ${this.options.password ?? ""}`), [230]);
    } else {
      this.expect(reply, [230]);
    }
    this.expect(await this.command("TYPE I"), [200]);
  }

  /** Makes sure a directory exists: if it can be entered it is there, otherwise it is created. */
  async mkdir(path: string): Promise<void> {
    if ((await this.command(`CWD ${path}`)).code === 250) return;
    this.expect(await this.command(`MKD ${path}`), [257]);
  }

  async store(path: string, data: Uint8Array): Promise<void> {
    // Enter the folder and send the bare name: a server may not take a path in STOR.
    const slash = path.lastIndexOf("/");
    const folder = slash > 0 ? path.slice(0, slash) : "/";
    const name = path.slice(slash + 1);
    this.expect(await this.command(`CWD ${folder}`), [250]);
    const pasv = await this.command("PASV");
    this.expect(pasv, [227]);
    const port = parsePasv(pasv.text);
    const dataSocket = await this.openData(port);
    try {
      const start = await this.command(`STOR ${name}`);
      this.expect(start, [125, 150]);
      await new Promise<void>((resolve, reject) => {
        dataSocket.once("error", reject);
        dataSocket.end(Buffer.from(data), () => resolve());
      });
    } finally {
      dataSocket.destroy();
    }
    this.expect(await this.read(), [226, 250]);
  }

  async quit(): Promise<void> {
    try {
      if (this.socket && !this.socket.destroyed) {
        this.socket.write("QUIT\r\n");
      }
    } finally {
      this.socket?.destroy();
    }
  }

  private openData(port: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.options.host, port });
      const timer = setTimeout(() => { socket.destroy(); reject(new FtpError("FTP data connection timed out")); }, this.timeoutMs);
      socket.once("connect", () => { clearTimeout(timer); resolve(socket); });
      socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
  }

  private expect(reply: FtpReply, codes: readonly number[]): FtpReply {
    if (!codes.includes(reply.code)) {
      const after = this.lastCommand ? ` to "${this.lastCommand.replace(/^(PASS) .*/, "$1 ***")}"` : "";
      throw new FtpError(`Unexpected FTP reply${after}: ${reply.code} ${reply.text}`, reply);
    }
    return reply;
  }

  private async command(line: string): Promise<FtpReply> {
    if (!this.socket || this.socket.destroyed) throw this.failure ?? new FtpError("FTP not connected");
    if (/[\r\n]/.test(line)) throw new FtpError("FTP command must not contain a line break");
    this.lastCommand = line;
    this.socket.write(`${line}\r\n`);
    return this.read();
  }

  private read(): Promise<FtpReply> {
    const ready = this.replies.shift();
    if (ready) return Promise.resolve(ready);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<FtpReply>((resolve, reject) => {
      const entry = { resolve, reject };
      this.waiting.push(entry);
      const timer = setTimeout(() => {
        const index = this.waiting.indexOf(entry);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(new FtpError("FTP server did not answer in time"));
      }, this.timeoutMs);
      const clear = () => clearTimeout(timer);
      const settle = entry.resolve;
      entry.resolve = (reply) => { clear(); settle(reply); };
      const fail = entry.reject;
      entry.reject = (error) => { clear(); fail(error); };
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      this.onLine(line);
    }
  }

  // A reply is "NNN text", or "NNN-text" ... "NNN text" when it spans several lines.
  private onLine(line: string): void {
    this.lines.push(line);
    const first = this.lines[0] ?? "";
    const code = /^(\d{3})([ -])/.exec(first);
    if (!code) { this.lines = []; return; }
    const last = /^(\d{3}) /.exec(line);
    if (code[2] === " " || (last && last[1] === code[1])) {
      const reply: FtpReply = { code: Number(code[1]), text: this.lines.join("\n").slice(4) };
      this.lines = [];
      const waiter = this.waiting.shift();
      if (waiter) waiter.resolve(reply); else this.replies.push(reply);
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const waiter of this.waiting.splice(0)) waiter.reject(error);
  }
}
