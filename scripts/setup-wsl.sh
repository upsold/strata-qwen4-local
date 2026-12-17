#!/usr/bin/env bash
set -euo pipefail

echo "=== 1. Checking NVIDIA CUDA passthrough inside WSL2 ==="
if ! command -v nvidia-smi >/dev/null 2>&1; then
  echo "ERROR: nvidia-smi not found in WSL2. Update your Windows NVIDIA driver and reboot after 'wsl --install'."
  exit 1
fi
nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv

echo ""
echo "=== 2. Checking RAM allocation (.wslconfig) ==="
free -h

echo ""
echo "=== 3. Installing Strata (Linux CUDA engine) ==="
export PATH="$HOME/.local/bin:$PATH"
if ! command -v strata >/dev/null 2>&1; then
  curl -fsSL --connect-timeout 15 --max-time 120 \
    https://github.com/Niko1221/Strata/releases/latest/download/install.sh -o /tmp/strata-install.sh
  sh /tmp/strata-install.sh
  rm -f /tmp/strata-install.sh
else
  echo "Strata already installed: $(command -v strata)"
fi

echo ""
echo "=== 4. Writing default Strata launch presets ==="
PRESET_DIR="$HOME/.config/strata/launch-presets"
mkdir -p "$PRESET_DIR"

cat > "$PRESET_DIR/qwen4-iq3-dflash2.json" <<'EOF'
{
  "access": "local",
  "api_key": null,
  "context": 65536,
  "custom_id": null,
  "custom_label": null,
  "data_dir": null,
  "dfly_model": null,
  "draft_tokens": null,
  "draft_vocab": null,
  "drafting": "dflash2",
  "effort": null,
  "engine_path": null,
  "expert_skip": null,
  "expert_vram": null,
  "extra": {},
  "family": "qwen4-35b-a3b",
  "gpu_roles": null,
  "gpus": null,
  "kv": null,
  "listen": null,
  "loop": null,
  "model": "GSQ-RCO-IQ3_XXS",
  "model_path": null,
  "mtp": null,
  "name": "Qwen4-IQ3-DFlash2",
  "no_key": false,
  "pack_path": null,
  "parallel": null,
  "ple": null,
  "port": 8081,
  "ram_budget": null,
  "resident_experts": false,
  "schema": "strata.launch/1",
  "split_engine": null,
  "thinking": null,
  "tier": null,
  "tune": "quick",
  "tune_allow_small": false,
  "turbo_ssd": false,
  "vision": "off",
  "vram_budget": null
}
EOF

cat > "$PRESET_DIR/qwen4-iq3-vision-dflash2.json" <<'EOF'
{
  "access": "local",
  "api_key": null,
  "context": 65536,
  "custom_id": null,
  "custom_label": null,
  "data_dir": null,
  "dfly_model": null,
  "draft_tokens": null,
  "draft_vocab": null,
  "drafting": "dflash2",
  "effort": null,
  "engine_path": null,
  "expert_skip": null,
  "expert_vram": null,
  "extra": {},
  "family": "qwen4-35b-a3b",
  "gpu_roles": null,
  "gpus": null,
  "kv": "int8",
  "listen": null,
  "loop": null,
  "model": "GSQ-RCO-IQ3_XXS",
  "model_path": null,
  "mtp": null,
  "name": "Qwen4-IQ3-Vision-DFlash2",
  "no_key": false,
  "pack_path": null,
  "parallel": null,
  "ple": null,
  "port": 8081,
  "ram_budget": null,
  "resident_experts": false,
  "schema": "strata.launch/1",
  "split_engine": null,
  "thinking": null,
  "tier": null,
  "tune": "skip",
  "tune_allow_small": false,
  "turbo_ssd": false,
  "vision": "cpu",
  "vram_budget": null
}
EOF

echo "Wrote presets:"
echo "  - $PRESET_DIR/qwen4-iq3-dflash2.json"
echo "  - $PRESET_DIR/qwen4-iq3-vision-dflash2.json"

echo ""
echo "=== 5. First-time model download + quick auto-tune ==="
echo "Strata will now download Qwen4-35B-A3B GSQ-RCO-IQ3_XXS + DFlash2 into Linux storage (~/.local/share/strata)."
echo "Once it reports 'ready', press Ctrl+C — the Windows auto-sleep proxy will manage launching & sleeping it."
echo ""
exec strata launch --preset "Qwen4-IQ3-DFlash2" --port 8081 --yes
