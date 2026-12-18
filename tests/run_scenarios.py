"""Run the 10 oppi behavioral scenarios against omp + extension/oppi-omp.ts."""
import json
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXT = ROOT / "extension" / "oppi-omp.ts"
MOCK = ROOT / "tests" / "smart_mock_llm.py"
OUT = ROOT / "tests" / "out"
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def bash(command: str, timeout: int | None = None) -> dict:
    args: dict = {"command": command}
    if timeout is not None:
        args["timeout"] = timeout
    return {"name": "bash", "arguments": args}


def make_scenarios(wd: Path, port1: int, port2: int) -> dict:
    return {
        "bg_server_no_redirect": dict(
            turns=[
                {"tool_calls": [bash(f"python3 -m http.server {port1} --bind 127.0.0.1 &\nsleep 0.8; echo started")]},
                {"tool_calls": [bash(f"curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{port1}; echo")]},
                {"content": "done"},
            ],
            post=f"sleep 0.5; code=$(curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{port1} || echo DEAD); echo after-exit:$code; pkill -f 'http.server {port1}' 2>/dev/null || true",
            cleanup_port=port1,
            check=lambda r: r["post"] == "after-exit:200" and r["results"][1].strip() == "200",
        ),
        "timeout_keeps_bg": dict(
            turns=[
                {"tool_calls": [bash(f"nohup python3 -m http.server {port2} --bind 127.0.0.1 > {wd}/s.log 2>&1 &\nsleep 60", timeout=2)]},
                {"tool_calls": [bash(f"curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{port2}; echo")]},
                {"content": "done"},
            ],
            post=f"code=$(curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{port2} || echo DEAD); echo after-exit:$code; pkill -f 'http.server {port2}' 2>/dev/null || true",
            cleanup_port=port2,
            run_timeout=20,
            check=lambda r: "timed out after 2.0s" in r["results"][0] and r["results"][1].strip() == "200" and r["post"] == "after-exit:200",
        ),
        "hang_no_timeout": dict(
            turns=[{"tool_calls": [bash("echo begin; sleep 400")]}, {"content": "done"}],
            env={"OPPI_BASH_TIMEOUT": "3"},
            run_timeout=12,
            check=lambda r: not r["timed_out"] and "timed out after 3.0s" in r["results"][0],
        ),
        "long_output": dict(
            turns=[{"tool_calls": [bash("echo 'FIRST: error: missing header foo.h'; seq 1 10000; echo 'LAST: Traceback: ValueError'; exit 2")]}, {"content": "done"}],
            check=lambda r: "FIRST: error: missing header foo.h" in r["results"][0] and "LAST: Traceback: ValueError" in r["results"][0] and "chars omitted" in r["results"][0] and "[exit code 2]" in r["results"][0],
        ),
        "progress_bar": dict(
            turns=[{"tool_calls": [bash("for i in $(seq 1 100); do printf '\\rdownloading %d%%' $i; done; printf '\\nfinished\\n'")]}, {"content": "done"}],
            check=lambda r: r["results"][0].strip() == "downloading 100%\nfinished",
        ),
        "image_read": dict(
            setup=f"echo {PNG} | base64 -d > {wd}/chart.png",
            turns=[{"tool_calls": [{"name": "read", "arguments": {"path": f"{wd}/chart.png"}}]}, {"content": "done"}],
            check=lambda r: f"Image {wd}/chart.png [image/png]" in r["results"][0],
        ),
        "multi_edit": dict(
            setup=f"printf 'def add(a, b):\\n    return a - b\\n\\n\\ndef mul(a, b):\\n    return a + b\\n' > {wd}/m.py",
            turns=[
                {"tool_calls": [{"name": "edit", "arguments": {"path": f"{wd}/m.py", "edits": [
                    {"oldText": "    return a - b", "newText": "    return a + b"},
                    {"oldText": "    return a + b\n", "newText": "    return a * b\n"},
                ]}}]},
                {"content": "done"},
            ],
            post=f"cat {wd}/m.py",
            check=lambda r: "return a + b" in r["post"] and "return a * b" in r["post"] and "-2     return a - b" in r["results"][0] and "+6     return a * b" in r["results"][0] and "-3 " not in r["results"][0] and "-4 " not in r["results"][0],
        ),
        "aliases": dict(
            setup=f"printf 'x = 1\\n' > {wd}/a.py",
            turns=[
                {"tool_calls": [{"name": "read", "arguments": {"file_path": f"{wd}/a.py"}}]},
                {"tool_calls": [{"name": "edit", "arguments": {"file_path": f"{wd}/a.py", "old_string": "x = 1", "new_string": "x = 2"}}]},
                {"tool_calls": [{"name": "bash", "arguments": {"cmd": f"cat {wd}/a.py"}}]},
                {"tool_calls": [{"name": "bash", "arguments": {"command": "sleep 0.1; echo ok", "timeoutSeconds": 10}}]},
                {"content": "done"},
            ],
            check=lambda r: "x = 1" in r["results"][0] and "Edited " in r["results"][1] and "-1 x = 1" in r["results"][1] and "+1 x = 2" in r["results"][1] and r["results"][2].strip() == "x = 2" and r["results"][3].strip() == "ok",
        ),
        "missing_arg": dict(
            turns=[
                {"tool_calls": [{"name": "read", "arguments": {"pathh": f"{wd}/x"}}]},
                {"tool_calls": [{"name": "bash", "arguments": {}}]},
                {"content": "done"},
            ],
            check=lambda r: 'missing required argument "path"' in r["results"][0] and 'Unknown argument "pathh"' in r["results"][0] and 'read takes:' in r["results"][0] and 'missing required argument "command"' in r["results"][1] and 'bash takes:' in r["results"][1],
        ),
        "write": dict(
            turns=[{"tool_calls": [{"name": "write", "arguments": {"path": f"{wd}/new/f.txt", "content": "a\nb\n"}}]}, {"content": "done"}],
            post=f"cat {wd}/new/f.txt",
            check=lambda r: r["post"] == "a\nb" and "(2 lines, 4 bytes)." in r["results"][0],
        ),
    }


def run_one(name: str) -> tuple[bool, dict]:
    out = OUT / name
    out.mkdir(parents=True, exist_ok=True)
    wd = out / "work"
    wd.mkdir(exist_ok=True)
    p1, p2 = free_port(), free_port()
    sc = make_scenarios(wd, p1, p2)[name]
    if sc.get("setup"):
        subprocess.run(["bash", "-c", sc["setup"]], check=True)
    script = out / "script.json"
    script.write_text(json.dumps(sc["turns"]))
    port = free_port()
    mock = subprocess.Popen([sys.executable, str(MOCK), str(port), str(script), str(out / "reqs")])
    time.sleep(0.2)
    try:
        agent_dir = out / "agent"
        agent_dir.mkdir(exist_ok=True)
        (agent_dir / "models.yml").write_text(
            f"providers:\n  mock:\n    baseUrl: http://127.0.0.1:{port}/v1\n    apiKey: MOCK_KEY\n    api: openai-completions\n"
            f"    models:\n      - id: mock\n        contextWindow: 200000\n        maxTokens: 8000\n        compat:\n          supportsDeveloperRole: false\n"
        )
        cmd = [
            "omp", "--print", "--mode", "json", "--no-session",
            "--no-extensions", "--no-skills", "--no-lsp",
            "--tools", "bash,read,edit,write",
            "-e", str(EXT),
            "--model", "mock/mock",
            "--", "Do the task.",
        ]
        env = {**os.environ, "PI_CODING_AGENT_DIR": str(agent_dir), "MOCK_KEY": "x", **sc.get("env", {})}
        timed_out = False
        t0 = time.time()
        try:
            proc = subprocess.run(cmd, cwd=wd, env=env, capture_output=True, text=True, timeout=sc.get("run_timeout", 15))
            rc = proc.returncode
        except subprocess.TimeoutExpired:
            timed_out = True
            rc = -9
        elapsed = round(time.time() - t0, 1)
        post = ""
        if sc.get("post"):
            post = subprocess.run(["bash", "-c", sc["post"]], capture_output=True, text=True, timeout=5).stdout.strip()
        if sc.get("cleanup_port"):
            subprocess.run(["pkill", "-f", f"http.server {sc['cleanup_port']}"], capture_output=True)
        reqs = sorted((out / "reqs").glob("agent-*.json"))
        results = []
        tools_n = sys_len = tools_len = -1
        if reqs:
            first = json.loads(reqs[0].read_text())
            tools_n = len(first.get("tools", []))
            tools_len = len(json.dumps(first.get("tools", [])))
            sys_len = len(str(first.get("messages", [{}])[0].get("content", "")))
            last = json.loads(reqs[-1].read_text())
            results = [m.get("content", "") for m in last.get("messages", []) if m.get("role") == "tool"]
        data = dict(rc=rc, timed_out=timed_out, elapsed=elapsed, post=post, results=results, tools_n=tools_n, sys_len=sys_len, tools_len=tools_len)
        ok = (rc == 0) and (not timed_out) and bool(results) and sc["check"](data)
        return ok, data
    finally:
        mock.terminate()
        try:
            mock.wait(timeout=3)
        except subprocess.TimeoutExpired:
            mock.kill()


def main() -> int:
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    names = sys.argv[1:] or list(make_scenarios(Path("/tmp"), 0, 0))
    passed = 0
    for name in names:
        ok, d = run_one(name)
        passed += int(ok)
        mark = "PASS" if ok else "FAIL"
        print(f"[{mark}] {name:22s} t={d['elapsed']}s tools={d['tools_n']} sys={d['sys_len']} tools_chars={d['tools_len']}")
        if not ok:
            print(f"  rc={d['rc']} timed_out={d['timed_out']} post={d['post']!r}")
            for i, res in enumerate(d["results"]):
                print(f"  [{i}] {str(res)[:260]!r}")
    print(f"\n{passed}/{len(names)} passed")
    return 0 if passed == len(names) else 1


if __name__ == "__main__":
    raise SystemExit(main())
