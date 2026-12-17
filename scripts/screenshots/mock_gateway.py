"""Scripted OpenAI-compatible gateway for README screenshots.

It replays one conversation: search the schema, describe two tables, write
the SQL, then explain it. The real front end runs every tool call against
the real demo database.

    python3 mock_gateway.py <port>
"""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SQL = """SELECT c.id, c.name, count(*) AS orders, sum(o.total) AS amount
FROM shop.orders o
JOIN shop.customers c ON c.id = o.customer_id
WHERE o.status = 'paid'
  AND o.created_at >= date_trunc('month', now()) - interval '1 month'
  AND o.created_at <  date_trunc('month', now())
GROUP BY c.id, c.name
ORDER BY amount DESC
LIMIT 10;"""

STEPS = [
    ("先按业务词找一下订单和客户相关的表。", ("search_schema", {"keywords": ["订单", "客户", "金额", "order", "customer", "total"], "schema": "shop"})),
    ("", ("describe_tables", {"tables": ["shop.orders", "shop.customers"]})),
    ("", ("write_sql", {"sql": SQL, "mode": "replace_all"})),
    ("已经写进编辑器：按客户汇总上个月已支付的订单，取金额最高的 10 位。"
     "订单表 `shop.orders` 用 `customer_id` 关联客户，只算 `status = 'paid'`，按下单时间划分月份。", None),
]


def chunk(delta, finish=None):
    return "data: " + json.dumps({"choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}, ensure_ascii=False) + "\n\n"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        body = json.dumps({"data": [{"id": "demo"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        msgs = req["messages"]
        last_user = max(i for i, m in enumerate(msgs) if m["role"] == "user")
        step = sum(1 for m in msgs[last_user:] if m["role"] == "tool")
        text, call = STEPS[min(step, len(STEPS) - 1)]

        out = [chunk({"content": text[i:i + 6]}) for i in range(0, len(text), 6)]
        if call:
            name, args = call
            out.append(chunk({"tool_calls": [{"index": 0, "id": f"call_{step}", "type": "function",
                                              "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}}]}))
            out.append(chunk({}, "tool_calls"))
        else:
            out.append(chunk({}, "stop"))
        out.append("data: [DONE]\n\n")

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        time.sleep(0.6)  # the model "thinking" before it answers
        for piece in out:
            self.wfile.write(piece.encode())
            self.wfile.flush()
            time.sleep(0.05)


ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
