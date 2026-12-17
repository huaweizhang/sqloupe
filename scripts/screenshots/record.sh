#!/bin/sh
# Re-records the README screenshots and GIFs into docs/screenshots:
# main-light.png, main-dark.png, ai.png, demo.gif and edit.gif.
#
#   scripts/screenshots/record.sh
#
# It builds sqloupe, starts a throwaway PostgreSQL in Docker with made-up
# data (seed.sql), a scripted OpenAI-compatible gateway (mock_gateway.py,
# the AI replies are canned, the queries run for real) and a sqloupe with a
# temporary data directory, then drives a headless Chromium (capture.mjs).
# Everything it started is removed at the end.
#
# Needs Docker, Node, and Python 3 with Pillow. Playwright's Chromium is
# installed on first use; set CHROME to use another Chromium instead.
# KEEP=1 keeps the working directory, with contact sheets of both GIFs.
# Ports: PG_PORT (55499), GATEWAY_PORT (4598), APP_PORT (4599).
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
pg_port=${PG_PORT:-55499}
gateway_port=${GATEWAY_PORT:-4598}
app_port=${APP_PORT:-4599}
container=sqloupe-screenshots-pg
app=http://127.0.0.1:$app_port

python3 -c "import PIL" 2>/dev/null || { echo "needs Pillow: pip3 install pillow" >&2; exit 1; }
for port in "$pg_port" "$gateway_port" "$app_port"; do
	if python3 -c "import socket,sys; socket.create_connection(('127.0.0.1', int(sys.argv[1])), 1)" "$port" 2>/dev/null; then
		echo "port $port is in use: set PG_PORT, GATEWAY_PORT or APP_PORT" >&2
		exit 1
	fi
done
if docker container inspect "$container" >/dev/null 2>&1; then
	echo "a container named $container already exists; remove it first" >&2
	exit 1
fi

work=$(mktemp -d)
pids=""
cleanup() {
	[ -n "$pids" ] && kill $pids 2>/dev/null || true
	docker rm -f "$container" >/dev/null 2>&1 || true
	if [ "${KEEP:-}" = 1 ]; then echo "kept $work"; else rm -rf "$work"; fi
}
trap cleanup EXIT
trap 'exit 1' INT TERM

echo "building sqloupe"
make -C "$root" build >/dev/null

echo "installing the browser driver"
(cd "$here" && npm install --no-audit --no-fund --silent)
if [ -z "${CHROME:-}" ]; then
	"$here/node_modules/.bin/playwright-core" install chromium
fi

echo "starting the demo database"
docker run -d --name "$container" -p "127.0.0.1:$pg_port:5432" \
	-e POSTGRES_USER=demo -e POSTGRES_PASSWORD=demo -e POSTGRES_DB=demo postgres:16-alpine >/dev/null
# pg_isready passes once during initdb, before the real server starts: wait for a query.
tries=0
until docker exec "$container" psql -U demo -d demo -Atc "select 1" >/dev/null 2>&1; do
	tries=$((tries + 1))
	[ $tries -lt 600 ] || { echo "the demo database did not start" >&2; exit 1; }
	sleep 0.1
done
docker exec -i "$container" psql -q -U demo -d demo -v ON_ERROR_STOP=1 <"$here/seed.sql" >/dev/null

echo "starting the gateway and sqloupe"
python3 -I "$here/mock_gateway.py" "$gateway_port" &
pids="$pids $!"
"$root/bin/sqloupe" -data "$work/data" -key-store=file -open=false -addr "127.0.0.1:$app_port" 2>"$work/sqloupe.log" &
pids="$pids $!"
python3 -I "$here/setup.py" "$app" "http://127.0.0.1:$gateway_port" "$pg_port" "$here/tabs.json"

echo "capturing"
node "$here/capture.mjs" "$app" "$work"

echo "assembling the GIFs"
python3 "$here/make_gif.py" "$work/frames-ai" "$work/demo.gif"
# The edit GIF shows only the editor and results, so the grid stays legible.
python3 "$here/make_gif.py" "$work/frames-edit" "$work/edit.gif" 248,0,1280,490
python3 "$here/sheet.py" "$work/demo.gif" "$work/demo-sheet.png" 8
python3 "$here/sheet.py" "$work/edit.gif" "$work/edit-sheet.png" 10

for f in main-light.png main-dark.png ai.png demo.gif edit.gif; do
	cp "$work/$f" "$root/docs/screenshots/$f"
done
echo "updated docs/screenshots; check them with git diff before committing"
