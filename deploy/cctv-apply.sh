#!/bin/bash
APP=/opt/cctv/app
runuser -u cctv -- /opt/cctv/node/bin/node $APP/gen-go2rtc.js || exit 1
systemctl restart cctv-go2rtc
python3 - <<'PY' | while read -r id; do systemctl enable --now "cctv-rec@$id"; done
import json, re
for c in json.load(open('/opt/cctv/app/config.json'))['cameras']:
    if re.fullmatch(r'[a-z][a-z0-9]{0,11}', str(c.get('id', ''))): print(c['id'])
PY
systemctl restart cctv-web
