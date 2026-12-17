"""Sets up a fresh sqloupe for the README screenshots: settings, the scripted
AI gateway, the demo connection and its tabs (tabs.json).

    python3 setup.py <app url> <gateway url> <postgres port> tabs.json
"""
import json
import sys
import time
import urllib.request

app, gateway, pg_port, tabs_file = sys.argv[1:5]
api = app.rstrip("/") + "/api"


def call(method, path, body=None):
    req = urllib.request.Request(api + path, method=method, headers={"Content-Type": "application/json"},
                                 data=None if body is None else json.dumps(body).encode())
    with urllib.request.urlopen(req) as r:
        raw = r.read()
        return json.loads(raw) if raw else None


for _ in range(600):
    try:
        call("GET", "/settings")
        break
    except Exception:
        time.sleep(0.1)
else:
    sys.exit("sqloupe did not start")

call("PUT", "/settings", {"rowLimit": 1000, "timeoutSeconds": 30, "theme": "light", "language": "zh"})
call("PUT", "/ai/config", {"endpoint": gateway, "model": "demo", "extraBody": "", "apiKey": "demo-key"})
ssh = {"enabled": False, "host": "", "port": 22, "username": "", "auth": "password", "keyPath": "", "hostKey": ""}
conn = call("POST", "/connections", {"name": "演示商城", "driver": "postgres", "host": "127.0.0.1", "port": int(pg_port),
                                     "username": "demo", "database": "demo", "tls": "disable", "color": "",
                                     "readOnly": False, "ssh": ssh, "password": "demo", "sshSecret": None})
for t in json.load(open(tabs_file)):
    tab = call("POST", "/tabs", {**t, "connectionId": conn["id"]})
    call("PATCH", f"/tabs/{tab['id']}", {"database": "shop"})
