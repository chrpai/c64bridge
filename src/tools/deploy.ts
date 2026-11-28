import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { defineToolModule } from "./types.js";
import { booleanSchema, objectSchema, stringSchema } from "./schema.js";
import { textResult } from "./responses.js";
import {
  ToolError,
  ToolExecutionError,
  ToolValidationError,
  toolErrorResult,
  unknownErrorResult,
} from "./errors.js";
import { assertSafeDevicePath } from "../devicePathSafety.js";
import { loadConfig } from "../config.js";
import { FtpClient, FtpError } from "./ftp.js";

/** Comma separated device folders that c64_deploy may write below. Unset: deploy is switched off. */
export const DEPLOY_ROOTS_ENV = "C64BRIDGE_DEPLOY_ROOTS";

export const DEPLOY_MAX_FILES = 500;
export const DEPLOY_MAX_BYTES = 16 * 1024 * 1024;

export interface DeployEntry {
  readonly local: string;
  readonly remote: string;
  readonly bytes: number;
}

export interface DeployPlan {
  readonly directories: readonly string[];
  readonly files: readonly DeployEntry[];
  readonly totalBytes: number;
}

function normaliseDevicePath(value: string): string {
  const parts = value.split("/").filter((segment) => segment !== "");
  return `/${parts.join("/")}`;
}

/** The configured deploy roots, normalised ("/sd/u64bbs/" and "sd/u64bbs" both become "/sd/u64bbs"). */
export function getDeployRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[DEPLOY_ROOTS_ENV];
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map(normaliseDevicePath)
    .filter((root) => root !== "/");
}

/** True when `target` is a root or lies below it. Device paths are case-insensitive. */
export function isUnderRoot(target: string, roots: readonly string[]): boolean {
  const lower = normaliseDevicePath(target).toLowerCase();
  return roots.some((root) => {
    const base = root.toLowerCase();
    return lower === base || lower.startsWith(`${base}/`);
  });
}

function deviceName(name: string, uppercase: boolean): string {
  if (name === "" || name === "." || name === ".." || /[\u0000-\u001f\u007f/\\]/.test(name)) {
    throw new ToolValidationError(`File name ${JSON.stringify(name)} cannot be stored on the device`, { path: "localPath" });
  }
  return uppercase ? name.toUpperCase() : name;
}

/**
 * Lists what a deploy would write: a file goes into `remoteDir`; a folder's contents go into
 * `remoteDir`, keeping its sub-folders. Symbolic links and names that start with "." are skipped.
 */
export async function planDeploy(localPath: string, remoteDir: string, uppercase: boolean): Promise<DeployPlan> {
  const base = normaliseDevicePath(remoteDir);
  const directories: string[] = [base];
  const files: DeployEntry[] = [];
  let totalBytes = 0;

  const add = (local: string, remote: string, bytes: number) => {
    if (files.length >= DEPLOY_MAX_FILES) {
      throw new ToolValidationError(`Deploy is limited to ${DEPLOY_MAX_FILES} files`, { path: "localPath" });
    }
    totalBytes += bytes;
    if (totalBytes > DEPLOY_MAX_BYTES) {
      throw new ToolValidationError(`Deploy is limited to ${DEPLOY_MAX_BYTES} bytes in total`, { path: "localPath" });
    }
    files.push({ local, remote, bytes });
  };

  const walk = async (dir: string, remote: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const target = `${remote}/${deviceName(entry.name, uppercase)}`;
      const local = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        directories.push(target);
        await walk(local, target);
      } else if (entry.isFile()) {
        add(local, target, (await lstat(local)).size);
      }
    }
  };

  const info = await lstat(localPath).catch(() => undefined);
  if (!info) {
    throw new ToolValidationError(`Local path not found: ${localPath}`, { path: "localPath" });
  }
  if (info.isSymbolicLink()) {
    throw new ToolValidationError("Local path must not be a symbolic link", { path: "localPath" });
  }
  if (info.isDirectory()) {
    await walk(localPath, base);
  } else if (info.isFile()) {
    add(localPath, `${base}/${deviceName(path.basename(localPath), uppercase)}`, info.size);
  } else {
    throw new ToolValidationError("Local path must be a file or a folder", { path: "localPath" });
  }
  return { directories, files, totalBytes };
}

const deployArgsSchema = objectSchema({
  description: "Arguments for uploading a file or folder to the device over FTP.",
  properties: {
    localPath: stringSchema({
      description: "File or folder on the computer running this server. A folder's contents are uploaded; symbolic links and names starting with '.' are skipped.",
      minLength: 1,
    }),
    remotePath: stringSchema({
      description: `Device folder to upload into, for example /sd/u64bbs. It must be, or lie below, a folder listed in ${DEPLOY_ROOTS_ENV}. Missing folders are created.`,
      minLength: 1,
    }),
    uppercase: booleanSchema({
      description: "Store names in upper case, as a C64 file system expects. Default false.",
      default: false,
    }),
    dryRun: booleanSchema({
      description: "List what would be uploaded and write nothing. Default false.",
      default: false,
    }),
  },
  required: ["localPath", "remotePath"],
  additionalProperties: false,
});

export const deployModule = defineToolModule({
  domain: "deploy",
  summary: "Upload files to the device's own file system over FTP, only below folders the user allowed.",
  resources: ["c64://guide/index"],
  defaultTags: ["deploy", "storage"],
  supportedPlatforms: ["c64u"] as const,
  workflowHints: [
    "Run once with dryRun to show the user what will be written, then upload.",
    "Uploading replaces files of the same name; say which folder was written.",
  ],
  tools: [
    {
      name: "c64_deploy",
      description: `Upload a local file or folder to the device over FTP. Writes only below the device folders listed in ${DEPLOY_ROOTS_ENV}; with that variable unset it refuses. Existing files of the same name are replaced.`,
      summary: "Copy files from the computer running this server into an allowed device folder.",
      inputSchema: deployArgsSchema.jsonSchema,
      effect: "destructive",
      tags: ["deploy", "upload", "ftp"],
      examples: [
        { name: "Deploy a program", description: "Upload one PRG", arguments: { localPath: "D:/GitHub/UltimateBoard/dist/ultimatebbs.prg", remotePath: "/sd/u64bbs" } },
        { name: "Preview a folder", description: "List without writing", arguments: { localPath: "D:/GitHub/UltimateBoard/systext", remotePath: "/sd/u64bbs/SYSTEXT", uppercase: true, dryRun: true } },
      ],
      async execute(args, ctx) {
        try {
          const parsed = deployArgsSchema.parse(args ?? {});
          assertSafeDevicePath(parsed.remotePath, "Remote path");
          const roots = getDeployRoots();
          if (roots.length === 0) {
            throw new ToolValidationError(
              `Deploy is switched off: set ${DEPLOY_ROOTS_ENV} to the device folder(s) it may write, for example /sd/u64bbs.`,
              { path: "remotePath" },
            );
          }
          if (!isUnderRoot(parsed.remotePath, roots)) {
            throw new ToolValidationError(
              `Remote path ${parsed.remotePath} is outside the allowed folders (${roots.join(", ")}).`,
              { path: "remotePath", details: { allowed: roots } },
            );
          }

          const plan = await planDeploy(parsed.localPath, parsed.remotePath, parsed.uppercase ?? false);
          const summary = {
            localPath: parsed.localPath,
            remotePath: normaliseDevicePath(parsed.remotePath),
            fileCount: plan.files.length,
            totalBytes: plan.totalBytes,
            files: plan.files.map((entry) => ({ remote: entry.remote, bytes: entry.bytes })),
          };
          if (parsed.dryRun) {
            return textResult(`Dry run: ${plan.files.length} file(s), ${plan.totalBytes} bytes would be uploaded to ${summary.remotePath}.`, {
              success: true,
              dryRun: true,
              ...summary,
            });
          }

          const config = loadConfig();
          const host = new URL(config.baseUrl).hostname;
          const ftp = new FtpClient({
            host,
            port: process.env.C64U_FTP_PORT ? Number(process.env.C64U_FTP_PORT) : 21,
            user: process.env.C64U_FTP_USER ?? "anonymous",
            password: process.env.C64U_FTP_PASSWORD ?? config.networkPassword ?? "",
            signal: ctx.signal,
          });
          ctx.logger.info("Deploying over FTP", { host, files: plan.files.length, remote: summary.remotePath });
          try {
            await ftp.connect();
            let done = 0;
            // Every parent folder first, shallowest first, so a nested name is never created early.
            const folders = new Set<string>();
            for (const directory of plan.directories) {
              const parts = directory.split("/").filter((part) => part !== "");
              for (let index = 1; index <= parts.length; index += 1) {
                folders.add(`/${parts.slice(0, index).join("/")}`);
              }
            }
            const rootDepth = Math.max(...roots.filter((root) => isUnderRoot(summary.remotePath, [root])).map((root) => root.split("/").length));
            for (const folder of [...folders].sort((a, b) => a.split("/").length - b.split("/").length)) {
              // Folders at or above an allowed root already exist or are not ours to create.
              if (folder.split("/").length >= rootDepth) await ftp.mkdir(folder);
            }
            for (const entry of plan.files) {
              await ftp.store(entry.remote, await readFile(entry.local));
              done += 1;
              ctx.reportProgress?.(done, plan.files.length, entry.remote);
            }
          } finally {
            await ftp.quit();
          }
          return textResult(`Uploaded ${plan.files.length} file(s), ${plan.totalBytes} bytes, to ${summary.remotePath}.`, {
            success: true,
            dryRun: false,
            ...summary,
          });
        } catch (error) {
          if (error instanceof ToolError) {
            return toolErrorResult(error);
          }
          if (error instanceof FtpError) {
            return toolErrorResult(new ToolExecutionError(`FTP deploy failed: ${error.message}`, {
              details: error.reply ? { code: error.reply.code, reply: error.reply.text } : undefined,
            }));
          }
          return unknownErrorResult(error);
        }
      },
    },
  ],
});
