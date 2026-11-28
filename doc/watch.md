# Watching the device screen (`c64_watch`)

The Ultimate can stream its video as UDP packets. `c64_watch` listens for that stream and keeps the newest
frame, so an assistant can look at the screen at any time without asking the device for anything. Nothing here
changes device state, and it keeps working across a device reset because the stream is configured on the device.

## Set up

1. Tell the server to listen when it starts. In the MCP client configuration add to the server's `env`:

   ```json
   "C64BRIDGE_VIDEO_LISTEN": "11000"
   ```

   Optional: `C64BRIDGE_VIDEO_BIND` (local address to bind), `C64BRIDGE_VIDEO_SHARE_DIR` (shared-frame folder,
   default `~/.c64bridge/video`), `C64BRIDGE_CLIP_DIR` (where clips go, default `~/.c64bridge/clips`).
2. Point the device at this computer once: `c64_stream` `start` with `stream: video` and `<this computer's IP>:11000`.
3. Allow UDP 11000 inbound for Node in the host firewall.

Only packets from the device's own address are accepted, unless `start` is called with `anySource: yes`.

## Operations

| op | what it does |
| --- | --- |
| `status` | Whether the watcher listens, its role, packets and frames received, age of the newest frame, and any packets rejected as coming from another address. Use it first when something looks wrong. |
| `snapshot` | The newest frame as a PNG, with its age. `waitMs` waits for a first frame, `maxAgeMs` asks for a fresher one. |
| `record` | Saves a clip: `seconds` (1-30), `fps` (1-25), `format` `gif` (one animated file) or `png` (a numbered file per frame). Files go under `~/.c64bridge/clips` and the paths are returned. With `background: yes` the call returns at once and the file appears when the time is up, so you can drive the device while it records. |
| `start` / `stop` | Start or stop listening without restarting the server. |

`c64_graphics` `capture_frame` uses the watcher's frames while it is listening. Without a watcher it falls back to
binding its own port, which repoints the device's stream away from this computer.

## Several servers on one computer

Some clients start more than one server process. Only one process can own a UDP port, so the others become
followers. The owner writes its newest frame to the share folder (about four times a second); a follower reads
that file, so every server can answer `snapshot` and `record` (a follower records at most four frames a second).
A follower takes the port over when the owner exits or stops sharing. `status` reports the role and the owner's
process id. No process is ever killed.

## Troubleshooting

* `status` shows 0 packets: the device is not streaming to this computer, or a firewall blocks UDP 11000.
* Packets ignored from another address: the device reaches this computer from an address other than the one
  resolved from the device host name; use `anySource: yes` or fix the address.
* Right after a device reset, early frames can be stale; wait a few seconds.
