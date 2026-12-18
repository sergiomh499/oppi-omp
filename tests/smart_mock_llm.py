"""Local OpenAI Chat Completions mock that answers tool-less probes without advancing the script."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(sys.argv[1])
SCRIPT = json.loads(Path(sys.argv[2]).read_text())
RECORD = Path(sys.argv[3])
RECORD.mkdir(parents=True, exist_ok=True)
lock = threading.Lock()
state = {"agent_n": 0, "all_n": 0}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"data": [{"id": "mock"}]}).encode())

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        is_agent = bool(body.get("tools"))
        with lock:
            an = state["all_n"]
            state["all_n"] += 1
            if is_agent:
                n = state["agent_n"]
                state["agent_n"] += 1
                (RECORD / f"agent-{n:03d}.json").write_text(json.dumps(body, indent=1))
            else:
                n = -1
        turn = {"content": "391"} if not is_agent else (SCRIPT[n] if n < len(SCRIPT) else {"content": "done"})
        calls = [
            {
                "index": i,
                "id": f"call_{n}_{i}",
                "type": "function",
                "function": {
                    "name": c["name"],
                    "arguments": c["arguments"] if isinstance(c["arguments"], str) else json.dumps(c["arguments"]),
                },
            }
            for i, c in enumerate(turn.get("tool_calls", []))
        ]
        prompt_tokens = len(json.dumps(body)) // 4
        usage = {"prompt_tokens": prompt_tokens, "completion_tokens": 10, "total_tokens": prompt_tokens + 10}
        finish = "tool_calls" if calls else "stop"
        if body.get("stream"):
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            delta = {"role": "assistant"}
            if turn.get("content"):
                delta["content"] = turn["content"]
            if calls:
                delta["tool_calls"] = calls
            for chunk in (
                {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                {"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
                {"choices": [], "usage": usage},
            ):
                chunk.update(id=f"m{an}", object="chat.completion.chunk", model="mock")
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            msg = {"role": "assistant", "content": turn.get("content")}
            if calls:
                msg["tool_calls"] = [{k: v for k, v in c.items() if k != "index"} for c in calls]
            out = {
                "id": f"m{an}",
                "object": "chat.completion",
                "model": "mock",
                "choices": [{"index": 0, "message": msg, "finish_reason": finish}],
                "usage": usage,
            }
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(out).encode())


ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
