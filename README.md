# Office CCTV Web Viewer

A self-hosted web app for watching and reviewing office CCTV from a browser. It combines a Hikvision DVR, Wi-Fi cameras and a VPS: live view over WebRTC, 5-minute recordings stored on the VPS with automatic cleanup, MP4 clip export, and role-based access per camera.

> Built as a hands-on network security and monitoring project. All addresses, domains and credentials in this repo are placeholders.

## Features

- **Live view** in the browser (WebRTC, low latency) with 1, 2x2 and 3x3 layouts
- **Playback** of recordings by camera, date and time range
- **MP4 clips** of up to 30 minutes, downloaded from the browser
- **Users and roles:** admin and viewer accounts, with each viewer limited to the cameras assigned to them
- **Status page** with camera and DVR health and disk usage
- **Access log** of logins and actions (admin only)
- **Automatic retention:** recordings are deleted after N days, capped by size, and the disk always keeps free space for other services
- **Backup streams:** Wi-Fi cameras fall back to their own stream if the DVR stops answering
- **Add camera form** (admin): add a camera from the browser at `/admin/cameras`

## Architecture

```
Cameras (DVR channels + Wi-Fi cameras)
        |  RTSP over a WireGuard tunnel
        v
go2rtc  ---->  ffmpeg recorder (5-minute MP4 segments, per camera)
   |                         |
   | WebRTC                  | /opt/cctv/rec/<camera>/
   v                         v
Node.js (Express) web app  <-- reads recordings, builds clips
        |
     nginx + HTTPS (Let's Encrypt)
        |
     Browser
```

| Part | Role |
|---|---|
| WireGuard | Private link between the office router and the VPS, so camera ports are never exposed to the internet |
| go2rtc | Pulls each RTSP stream once and serves it to browsers (WebRTC) and to the recorder |
| ffmpeg | Records each stream without re-encoding, in 5-minute MP4 files |
| Node.js app | Login, roles, live and playback pages, clips, status, access log |
| nginx | HTTPS reverse proxy in front of the app |
| systemd | Runs the app, go2rtc, one recorder per camera and a cleanup timer |

## Repository layout

```
app/
  server.js              web app and API
  common.js              config loading and RTSP URL helper
  gen-go2rtc.js          generates go2rtc.yaml from config.json
  config.example.json    example configuration (copy to config.json)
  public/                login page, main page, scripts and styles
deploy/
  systemd/               service and timer units
  nginx/                 example site config
  cctv-rec-clean.sh      retention cleanup (age, size and free-space limits)
```

## Requirements

- A Linux VPS (Ubuntu) with a public IP and a domain name
- A WireGuard link to the office router, with routes to the DVR and cameras
- Node.js 20, ffmpeg, nginx, certbot and the go2rtc binary
- A Hikvision-compatible DVR or IP cameras that provide H.264 RTSP streams

## Setup (outline)

1. Create a system user `cctv` and the folders `/opt/cctv/{app,bin,rec}`.
2. Install the Node.js dependencies:
   ```bash
   cd /opt/cctv/app && npm ci --omit=dev
   ```
3. Copy `config.example.json` to `config.json` and fill in the values. Keep the file private:
   ```bash
   cp config.example.json config.json && chmod 600 config.json
   # generate the session secret
   openssl rand -hex 32
   ```
4. Generate the stream config, then install the systemd units from `deploy/systemd/`:
   ```bash
   node gen-go2rtc.js
   systemctl daemon-reload
   systemctl enable --now cctv-go2rtc cctv-web cctv-rec-clean.timer
   systemctl enable --now cctv-rec@<camera-id>     # one per camera
   ```
5. Create the first admin user. This writes a bcrypt hash to `data/users.json`:
   ```bash
   cd /opt/cctv/app
   ADMIN_USER=admin ADMIN_PASS='choose-a-strong-password' node -e '
     const b=require("bcryptjs"),fs=require("fs");
     fs.mkdirSync("data",{recursive:true});
     fs.writeFileSync("data/users.json",JSON.stringify({users:[{username:process.env.ADMIN_USER,hash:b.hashSync(process.env.ADMIN_PASS,12),role:"admin",cams:[],ver:0}]},null,2),{mode:0o600});'
   chown cctv:cctv data/users.json
   ```
6. Set up the nginx site from `deploy/nginx/` with a Let's Encrypt certificate, then open the site and sign in..
   
## Configuration

Key options in `config.json`:

| Option | Meaning |
|---|---|
| `recDays` | Days of recordings to keep (default 3) |
| `recMaxGB` | Upper limit for the recordings folder |
| `recMinFreeGB` | Free space to always leave on the disk |
| `maxClipMinutes` | Longest clip a user can export |
| `maxPlayback` | Simultaneous playback sessions |
| `cameras[]` | `id`, `name`, DVR `live` and `track` channel, optional `direct` backup URL |

## Adding a camera

1. Make the camera reachable from the VPS (through the DVR or the WireGuard link) and set its sub-stream to **H.264**.
2. Add an entry to `cameras` in `config.json`.
3. Regenerate the stream config and restart:
   ```bash
   node gen-go2rtc.js
   systemctl restart cctv-go2rtc cctv-web
   systemctl enable --now cctv-rec@<camera-id>
   ```
4. Assign the camera to viewer accounts in the Admin page.

For a camera with no DVR channel, leave `live` out and set only `direct`. For a camera on another network, run WireGuard and go2rtc on a small device there and point `direct` at it.

## Adding a camera from the browser

Admins open `/admin/cameras`, fill in an ID, a name, and a DVR channel or a direct `rtsp://` address. The app checks the input, saves it to `config.json` and touches `apply.trigger`. A systemd path unit then runs a fixed root-owned script (`deploy/cctv-apply.sh`) that regenerates the stream list, restarts go2rtc, enables the recorder and restarts the web app.

The web app never runs code as root. Only `rtsp://` addresses to private IPs are accepted, and characters that could change a stream source are refused.

## Storage sizing

Recordings are the camera sub-streams copied without re-encoding, so size depends on bitrate:

- About 10.8 MB per day for each 1 kbps of stream bitrate
- Measured on this deployment: about 8 GB per day for six cameras
- Day and night differ a lot (infrared and movement increase size)

Check real usage after a full day:

```bash
find /opt/cctv/rec -name '*.mp4' -mmin -1440 -printf '%s\n' | awk '{t+=$1} END {printf "%.1f GB/day\n", t/1e9}'
```

## Security notes

- Passwords are stored as bcrypt hashes; sessions use signed cookies, secure and HTTPS only
- Login attempts are rate limited per IP
- Viewer accounts can only see the cameras assigned to them; admin actions are logged
- Camera and DVR credentials live only in `config.json` (mode 600), which is git-ignored
- Cameras are reached through WireGuard only, and the web app listens on localhost behind nginx
- Services run as an unprivileged user with systemd hardening (`NoNewPrivileges`, `ProtectSystem`)
- Cleanup never lets recordings fill the disk

Ideas for the future: two-factor login for admins, offline-camera alerts, and an "add camera" form that accepts only RTSP URLs.

## Screenshots

**Live view** (3x3 grid, click a camera to enlarge)

![Live view](/live-view.png)

**Playback** (pick a camera, date and 5-minute slot, then play or save as MP4)

![Playback](/playback.png)

**Status** (camera health, recording state and disk usage)

![Status](/status.png)

**Add camera** (admin form at `/admin/cameras`)

![Add camera](/addcam.png)

**Add camera** (admin form at `/admin/cameras`)

![Add camera](/addcam.png)

## Tech stack

Node.js, Express, WebRTC, go2rtc, ffmpeg, WireGuard, nginx, systemd, Ubuntu

## What I learned

- **Measure before you size.** I first estimated storage from typical bitrates. Checking real 24-hour totals gave a different number (about 8 to 10 GB a day for six cameras), and per-camera use ranged from under 0.5 GB for a quiet infrared scene to 4 GB for a busy room.
- **Use sub-streams for recording.** Copying the low-resolution stream without re-encoding keeps CPU use near zero and storage small, at the cost of lower resolution.
- **Browsers only play H.264.** Cameras set to H.265 gave a black tile until their streams were changed. Testing each URL with `ffprobe` before adding it saved a lot of guessing.
- **Check that a camera has a picture, not only a stream.** One analog channel recorded the DVR's "no video" screen for days. The recorder was healthy, but the content was useless.
- **Retention needs several limits.** Age alone is not enough. Combining an age limit, a size cap and a free-space reserve means recordings can never fill a shared disk.
- **Patches can undo each other.** Re-running an earlier patch script would have turned off the local RTSP port the recorders use. I now keep one source of truth for configuration and generate the stream config from it.
- **Keep secrets out of version control.** Setup scripts held camera logins, so the repository is built only from the final application files, with an example config and a `.gitignore`, and a scan for secrets before every push.
- **Private tunnels beat open ports.** Reaching cameras only through WireGuard means no camera port is exposed. Remote cameras can join through a small relay device instead of a port forward.
- **Operations matter as much as code.** Status checks, clear failure messages and a written runbook make the system something another person can run.
