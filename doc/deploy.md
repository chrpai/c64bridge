# Deploying files with c64_deploy

`c64_deploy` uploads a local file or folder to the device over FTP. It is meant for a
build-deploy-reset loop: build on the computer that runs this server, deploy, then reset and
read memory with `c64_system` and `c64_memory`.

## Switching it on

Deploy refuses to write anywhere until the device folders it may write are listed:

```
C64BRIDGE_DEPLOY_ROOTS=/sd/u64bbs
```

Several folders are separated by commas. A `remotePath` must be one of them or lie below one.
Missing folders below the allowed root are created. Folders above it are never created.

The tool counts as `destructive` for `C64BRIDGE_ACCESS`: it is refused under `no-destructive`
and `read-only`.

## Connection

The FTP host is the host of the configured device (`C64U_HOST`). Optional settings:

| variable | default |
| --- | --- |
| `C64U_FTP_PORT` | 21 |
| `C64U_FTP_USER` | anonymous |
| `C64U_FTP_PASSWORD` | the network password (`C64U_PASSWORD`), else empty |

## Arguments

- `localPath`: a file, or a folder whose contents are uploaded. Symbolic links and names that
  start with `.` are skipped. At most 500 files and 16 MiB per call.
- `remotePath`: the device folder to upload into.
- `uppercase`: store names in upper case (a C64 file system expects it).
- `dryRun`: list what would be written and write nothing.

Existing files of the same name are replaced.
