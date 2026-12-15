#!/usr/bin/env bash
# Office CCTV - VPS recording cleanup (runs every 10 minutes from cctv-rec-clean.timer)
# 1) delete segments older than recDays  2) keep total under recMaxGB  3) keep recMinFreeGB free on the disk
set -u
CFG=${CCTV_CONFIG:-/opt/cctv/app/config.json}
read -r R DAYS MAX_KB MINFREE_KB < <(python3 - "$CFG" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
print(c.get("recDir", "/opt/cctv/rec"), int(c.get("recDays", 3)),
      int(float(c.get("recMaxGB", 90)) * 1048576), int(float(c.get("recMinFreeGB", 20)) * 1048576))
PY
)
[ -d "$R" ] || exit 0
n=$(find "$R" -type f -name '*.mp4' -mmin +$((DAYS * 1440)) -print -delete | wc -l)
[ "$n" -gt 0 ] && logger -t cctv-rec "deleted $n segments older than $DAYS days"
for i in $(seq 1 200); do
  used=$(du -sk "$R" | cut -f1)
  free=$(df -Pk "$R" | awk 'NR==2{print $4}')
  [ "$used" -le "$MAX_KB" ] && [ "$free" -ge "$MINFREE_KB" ] && break
  old=$(find "$R" -type f -name '*.mp4' -mmin +1 -printf '%T@ %p\n' | sort -n | head -5 | cut -d' ' -f2-)
  [ -n "$old" ] || break
  printf '%s\n' "$old" | xargs -d '\n' rm -f
  logger -t cctv-rec "space limit: removed 5 oldest segments (used $((used/1024)) MB, free $((free/1024)) MB)"
done
find "$R" -type f -name '*.mp4' -size -20k -mmin +10 -delete   # empty/broken leftovers
exit 0
