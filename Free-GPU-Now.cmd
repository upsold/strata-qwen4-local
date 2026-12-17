@echo off
echo Putting Strata to sleep and freeing GPU VRAM + WSL RAM...
curl.exe -s -X POST http://127.0.0.1:8080/_sleep >nul 2>&1
nvidia-smi --query-gpu=memory.used,memory.total --format=csv
timeout /t 3 >nul
