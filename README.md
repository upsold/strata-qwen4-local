# Local Qwen4-35B-A3B Engine + Auto-Sleep Proxy (Windows + WSL2 + Strata)

Turnkey setup for running **Qwen4-35B-A3B** (`ISTA-DASLab GSQ-RCO-IQ3_XXS` + lossless **DFlash2** speculative decoding, 64K context) locally on **Windows 11 + WSL2 Ubuntu** with an **NVIDIA 12–16+ GB RTX GPU** and **32 GB+ system RAM**, exposed at `http://127.0.0.1:8080/v1` for **T3 Code / OpenCode** or any OpenAI-compatible client.

## Why This Setup
- **Strata (WSL2 CUDA engine)**: Runs `Qwen4-35B-A3B GSQ-RCO-IQ3_XXS` (~15.2 GiB total expert footprint + DFlash2) with fast GPU-resident execution and automatic host-RAM streaming for the PLE n-gram table.
  - **16 GB VRAM (e.g., RTX 4070 Ti Super / 4080 / 5070 Ti)**: Nearly the entire model fits resident in VRAM with minimal expert spill and generous KV headroom.
  - **12 GB VRAM (e.g., RTX 4070 / 4070 Super)**: Streams cold experts from RAM cleanly while keeping hot experts + DFlash2 in VRAM.
- **2-Stage Auto-Sleep Proxy (`strata-proxy.mjs`)**:
  - **Idle (0 VRAM / 0 WSL RAM)** when you aren't chatting so gaming / desktop apps get 100% of your GPU.
  - **Auto-wakes on first request** (buffers the incoming request, wakes Strata inside WSL2 on `:8081`, then streams the response back on `:8080`).
  - **Stage 1 sleep (default 5 min idle)**: Stops Strata to free **100% GPU VRAM**, keeps WSL2 warm for ~12–16s resumes.
  - **Stage 2 deep sleep (default 30 min idle)**: Terminates WSL2 Ubuntu to reclaim system RAM too.
  - **Hot-swapping**: Switching between text, vision, and optional abliterated presets swaps cleanly without manual restarts.

---

## Requirements
- Windows 11 with an up-to-date NVIDIA Game Ready / Studio driver
- NVIDIA RTX GPU with **12 GB+** VRAM (16 GB recommended)
- **32 GB+** system RAM
- **WSL2 Ubuntu** (`wsl --install -d Ubuntu`, then reboot and create your Linux user)
- **Node.js 20+ LTS** installed on Windows (`node -v`)

---

## Quick Start

### 1. Clone this repo
```powershell
git clone https://github.com/upsold/strata-qwen4-local.git
cd strata-qwen4-local
```

### 2. Run the Windows installer
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1
```
This will:
1. Write `%USERPROFILE%\.wslconfig` (`memory=24GB`, `swap=8GB` on 32 GB hosts — backs up any existing file).
2. Copy `configs\opencode.example.json` to `%USERPROFILE%\.config\opencode\opencode.json` (if not already present).
3. Register the hidden auto-start Scheduled Task `StrataAutoSleepProxy` (`strata-proxy-hidden.vbs`) and start it on `http://127.0.0.1:8080`.

Apply the new `.wslconfig` RAM limit:
```powershell
wsl --shutdown
```

### 3. Install Strata & download Qwen4 inside WSL2 (one-time)
Open PowerShell in the repo folder and run:
```powershell
wsl -d Ubuntu -- bash -c 'bash "$(wslpath -a scripts/setup-wsl.sh)"'
```
This checks CUDA passthrough + WSL RAM, installs Strata, writes the `Qwen4-IQ3-DFlash2` and `Qwen4-IQ3-Vision-DFlash2` presets, downloads `Qwen4-35B-A3B GSQ-RCO-IQ3_XXS` + `DFlash2` into Linux storage (`~/.local/share/strata`, never `/mnt/c/`), and runs Strata's quick hardware auto-tune.

Once Strata prints that the server is ready, press **`Ctrl+C`** — the Windows proxy now handles starting, hot-swapping, and sleeping Strata automatically.

### 4. Verify
```powershell
# Check proxy status (does NOT wake the GPU)
curl.exe -s http://127.0.0.1:8080/_status

# List models
curl.exe -s http://127.0.0.1:8080/v1/models
```
Then open **T3 Code / OpenCode** and select **`Qwen 4 35B-A3B (GSQ-RCO IQ3_XXS + DFlash2, 64K)`**. The first message wakes the engine automatically; after 5 minutes idle, VRAM drops back to 0 MB.

---

## Controls & Environment Variables

| Endpoint / Script | Action |
|---|---|
| `GET http://127.0.0.1:8080/_status` | Live state (`sleeping` / `warm` / `running`), active model, idle timers (never wakes GPU) |
| `POST http://127.0.0.1:8080/_sleep` | Stage 2 deep sleep immediately (0 VRAM + 0 WSL RAM) |
| `POST http://127.0.0.1:8080/_sleep?stage=vram` | Stage 1 sleep immediately (0 VRAM, WSL stays warm) |
| `Free-GPU-Now.cmd` | One-click deep sleep + `nvidia-smi` check |
| `Start-Strata-Proxy.cmd` | Run proxy in foreground for debugging |
| `scripts/uninstall-windows.ps1` | Stop proxy and remove the Scheduled Task |

Optional environment variables for `strata-proxy.mjs`:
- `STRATA_PROXY_PORT` (default `8080`)
- `STRATA_UPSTREAM_PORT` (default `8081`)
- `STRATA_WSL_DISTRO` (default `Ubuntu`)
- `STRATA_WSL_USER` (optional; defaults to your WSL distro's default user)
- `STRATA_VRAM_IDLE_SECONDS` (default `300` = 5 min)
- `STRATA_WSL_IDLE_SECONDS` (default `1800` = 30 min)
- `STRATA_OLLAMA_KEEP_MODELS` (comma-separated Ollama model names not to auto-stop)
- `STRATA_LOG_PATH` (default `./strata-proxy.log`)

---

## Optional: Vision & Abliterated Presets
- **Vision (`qwen4-35b-a3b-gsq-rco-iq3_xxs-vision`)**: Pre-configured by `scripts/setup-wsl.sh` using CPU vision tower (`vision: "cpu"`, `kv: "int8"`). Selecting it in OpenCode/T3 automatically hot-swaps presets.
- **Abliterated (`qwen4-35b-a3b-gsq-rco-iq3_xxs-abliterated`)**: If you download an abliterated `GSQ-RCO-IQ3_XXS` shard 1 into `~/models/qwen4-gsq-rco-abliterated/` and symlink shard 2 + `mmproj-BF16.gguf` from `~/.local/share/strata/Strata-data/models/qwen4-35b-a3b/`, create a matching `Qwen4-IQ3-Abliterated-DFlash2` launch preset in `~/.config/strata/launch-presets/`.
