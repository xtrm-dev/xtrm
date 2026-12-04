#!/usr/bin/env python3
"""Threads host bench: one uninterrupted process lifetime, private tmux socket, N pi panes.

The XTRM-1259 predicates ask for numbers, not adjectives, so the harness builds its own fixture: a
private tmux socket, one window per pane, a copy of `/bin/sh` named `pi` (discovery identifies panes by
their process name), and a synthetic transcript per pane that ends with an open tool call so the agent
reads as `working`. Nothing outside the run directory is read or written.

Phases: cold snapshot, warm discovery with no client, a pane-scoped active stream, a whole-session
active stream, and the idle grace. CPU is the server's own utime+stime plus its reaped children's
cutime+cstime, with the private tmux daemon reported separately, so a helper process cannot hide in
someone else's accounting. RSS and VmHWM come from `/proc/<pid>/status`.

Usage:
  python3 scripts/resource-bench.py [--serve node|preview] [--panes 15] [--warm 45] [--port 0]

Environment: PORT, HOST, THREADS_* and ATTENTION_WATCH_MS are passed through to the server, so a
cadence change can be measured without editing anything.
"""
import argparse
import http.client
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request

PACKAGE = pathlib.Path(__file__).resolve().parent.parent
CLOCK = os.sysconf("SC_CLK_TCK")


def build_transcript(path: pathlib.Path, panes: int, pane: int) -> None:
    """A settled-looking session with an open turn: `statusOf` reports `working` for it."""
    rows = []
    parent = None
    # A real pane holds a session of a few megabytes; the parse cost per pass only shows up at that size.
    for turn in range(60):
        for message in (
            {"role": "user", "content": f"bench question {pane}-{turn}"},
            {"role": "assistant", "content": [{"type": "text", "text": f"bench answer {pane}-{turn}"}]},
        ):
            rows.append({"type": "message", "id": f"m{pane}-{turn}-{message['role']}", "parentId": parent,
                         "timestamp": 1_760_000_000_000, "message": message})
            parent = rows[-1]["id"]
    rows.append({"type": "message", "id": f"m{pane}-open", "parentId": parent,
                 "timestamp": 1_760_000_100_000,
                 "message": {"role": "assistant", "stopReason": "toolUse",
                             "content": [{"type": "toolCall", "id": f"t{pane}", "name": "Bash",
                                          "arguments": {"command": "sleep 1"}}]}})
    path.write_text("\n".join(json.dumps(row) for row in rows) + "\n")


def encode_cwd(path: pathlib.Path) -> str:
    """The directory name pi uses for a session: the cwd with its edges and separators normalised."""
    return f"--{str(path).lstrip('/').replace('/', '-')}--"


def build(root: pathlib.Path, panes: int) -> tuple[pathlib.Path, pathlib.Path]:
    shutil.rmtree(root, ignore_errors=True)
    home = root / "home"
    sessions = home / ".pi" / "agent" / "sessions"
    (home / ".claude").mkdir(parents=True)
    sessions.mkdir(parents=True)
    # Discovery names a pane's agent from the process: a copy of `sleep` called `pi` is the whole
    # fixture. `comm` is the file name, so the copy needs no interpreter and no side effects.
    wrapper = root / "pi"
    shutil.copyfile("/bin/sleep", wrapper)
    wrapper.chmod(0o755)
    for index in range(panes):
        pane = root / f"pane-{index}"
        pane.mkdir()
        target = sessions / encode_cwd(pane)
        target.mkdir()
        build_transcript(target / f"pi-{index}.jsonl", panes, index)
    sock = root / "bench.sock"
    env = dict(os.environ, TMUX="", TMUX_PANE="")
    for index in range(panes):
        pane = root / f"pane-{index}"
        command = [str(wrapper), "86400"]
        if index == 0:
            tmux = ["tmux", "-S", str(sock), "-f", "/dev/null", "new-session", "-d", "-s", "bench",
                    "-n", "w0", "-c", str(pane), *command]
        else:
            tmux = ["tmux", "-S", str(sock), "new-window", "-d", "-t", f"bench:{index}",
                    "-n", f"w{index}", "-c", str(pane), *command]
        subprocess.run(tmux, env=env, check=True)
        time.sleep(0.05)
    return home, sock


def tmux_pid(sock: pathlib.Path) -> int:
    listing = subprocess.run(["tmux", "-S", str(sock), "list-sessions", "-F", "#{pid}"],
                             capture_output=True, text=True, check=True)
    return int(listing.stdout.split()[0])


def status_of(pid: int) -> dict[str, str]:
    text = pathlib.Path(f"/proc/{pid}/status").read_text()
    return dict(line.split(":", 1) for line in text.splitlines() if ":" in line)


def proc(pid: int) -> dict[str, float]:
    # After the ") " the first field is `state` (field 3), so index = field number - 3: utime 14, stime
    # 15, cutime 16, cstime 17 — the reaped children are 13 and 14 here, not 15 and 16.
    fields = pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    own = (int(fields[11]) + int(fields[12])) / CLOCK
    reaped = (int(fields[13]) + int(fields[14])) / CLOCK
    status = status_of(pid)
    return {
        "own": own,
        "reaped": reaped,
        "rss": int(status["VmRSS"].split()[0]) / 1024,
        "peak": int(status["VmHWM"].split()[0]) / 1024,
    }


class Bench:
    def __init__(self, root: pathlib.Path) -> None:
        self.root = root
        self.lines: list[str] = []

    def out(self, phase: str, **data: object) -> None:
        line = json.dumps(dict(phase=phase, **data))
        print(line, flush=True)
        self.lines.append(line)
        with (self.root / "metrics.jsonl").open("a") as handle:
            handle.write(line + "\n")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--serve", choices=["node", "preview"], default="node")
    parser.add_argument("--panes", type=int, default=int(os.environ.get("BENCH_PANES", "15")))
    parser.add_argument("--warm", type=int, default=int(os.environ.get("BENCH_WARM_S", "45")))
    parser.add_argument("--port", default="0")
    parser.add_argument("--root", default=None)
    args = parser.parse_args()

    root = pathlib.Path(args.root or tempfile.mkdtemp(prefix="threads-resource-bench-"))
    root.mkdir(parents=True, exist_ok=True)
    bench = Bench(root)
    home, sock = build(root, args.panes)
    env = dict(os.environ, HOME=str(home), CLAUDE_CONFIG_DIR=str(home / ".claude"),
               PI_VIEWER_TMUX_SOCKET=str(sock), PI_VIEWER_TMUX_SOCKETS="[]",
               PI_VIEWER_HOST_ID="bench", TMUX="", TMUX_PANE="",
               THREADS_TAIL_BYTES="1048576", THREADS_CACHE_BYTES="134217728", PORT=args.port)
    if args.serve == "node":
        child = subprocess.Popen(["node", "server/serve.ts"], cwd=str(PACKAGE), env=env,
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    else:
        startup = ("import {preview} from 'vite'; const s=await preview({preview:{host:'127.0.0.1',port:0}});"
                   " console.log('READY '+s.httpServer.address().port)")
        child = subprocess.Popen(["node", "--input-type=module", "-e", startup], cwd=str(PACKAGE), env=env,
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    clients: list[Stream] = []
    origin = ""
    try:
        for line in child.stdout:
            if line.startswith("READY "):
                origin = line.split()[-1].strip()
                break
        else:
            raise RuntimeError("server failed to boot")
        port = int(origin.rsplit(":", 1)[-1])
        daemon = tmux_pid(sock)
        started = time.monotonic()
        inventory = Stream(port, "/api/stream?viewer=bench", clients)
        assert inventory.ready.wait(20)
        elapsed = time.monotonic() - started
        boot = proc(child.pid)

        def health() -> dict:
            return json.load(urllib.request.urlopen(origin + "/api/health", timeout=5))

        def sample() -> dict:
            return {"t": time.monotonic(), "proc": proc(child.pid), "tmux": proc(daemon)["own"], "health": health()}

        def _spawn_delta(a: dict, b: dict) -> dict:
            before = a["health"].get("spawns") or {}
            after = b["health"].get("spawns") or {}
            return {label: after[label] - before.get(label, 0) for label in after}

        def _cpu_delta(a: dict, b: dict) -> dict:
            before = (a["health"].get("cpu") or {}).get("labels", {})
            after = (b["health"].get("cpu") or {}).get("labels", {})
            return {
                label: {"ms": round((after[label]["micros"] - before.get(label, {"micros": 0})["micros"]) / 1000, 1),
                        "calls": after[label]["count"] - before.get(label, {"count": 0})["count"]}
                for label in after
            }

        def stages(snap: dict) -> dict:
            names = ("discovery", "transcriptDelta", "specialistsJoin", "serialise")
            return {name: snap["health"]["stages"].get(name, {}) for name in names}

        def report(label: str, a: dict, b: dict, **extra: object) -> None:
            span = b["t"] - a["t"]
            cpu = ((b["proc"]["own"] + b["proc"]["reaped"]) - (a["proc"]["own"] + a["proc"]["reaped"])) * 100 / span
            daemon_cpu = (b["tmux"] - a["tmux"]) * 100 / span
            discoveries = lambda snap: snap["health"]["stages"].get("discovery", {}).get("count", 0)
            bench.out(label, duration_s=round(span, 2),
                      cpu_own_pct=round((b["proc"]["own"] - a["proc"]["own"]) * 100 / span, 2),
                      cpu_reaped_children_pct=round((b["proc"]["reaped"] - a["proc"]["reaped"]) * 100 / span, 2),
                      cpu_with_children_pct=round(cpu, 2), tmux_cpu_pct=round(daemon_cpu, 2),
                      cpu_gated_total_pct=round(cpu + daemon_cpu, 2),
                      rss_mib=b["proc"]["rss"], peak_mib=b["proc"]["peak"],
                      cache_bytes=b["health"]["cache"]["bytes"],
                      projection_bytes=b["health"]["cache"]["projectionBytes"],
                      cache_budget=b["health"]["cache"]["budget"], streams=b["health"]["streams"],
                      heap_used_mib=round(b["health"]["memory"]["heapUsed"] / 1048576, 1),
                      heap_total_mib=round(b["health"]["memory"]["heapTotal"] / 1048576, 1),
                      external_mib=round(b["health"]["memory"]["external"] / 1048576, 1),
                      discoveries=discoveries(b) - discoveries(a),
                      pane_reads=b["health"].get("capturePaneSpawns", 0) - a["health"].get("capturePaneSpawns", 0),
                      spawns=_spawn_delta(a, b),
                      # The server's own attribution: how many milliseconds of CPU discovery and the pane
                      # watch each spent in this window, so a shared host cannot blur the split.
                      cpu_ms=_cpu_delta(a, b),
                      stages=stages(b), watch=b["health"].get("paneWatch"), **extra)

        agents = inventory.snapshot["sessions"][0]["agents"]
        bench.out("cold_snapshot", cold_ms=round(elapsed * 1000), boot_rss_mib=boot["rss"],
                  loaded_rss_mib=proc(child.pid)["rss"], snapshot_bytes=inventory.bytes,
                  panes=len(agents), with_session_file=sum(1 for a in agents if a.get("sessionFile")),
                  health=health()["cache"])
        inventory.close()
        assert health()["streams"] == 0

        before = sample()
        time.sleep(args.warm)
        report("warm_discovery_no_thread", before, sample())

        pi = [a for a in agents if a.get("provider") == "pi" and a.get("sessionFile")]
        files = [pathlib.Path(a["sessionFile"]) for a in pi]
        tails: dict[pathlib.Path, str] = {}
        for f in files:
            rows = [json.loads(row) for row in f.read_text().splitlines() if row.startswith("{")]
            tails[f] = next(row["id"] for row in reversed(rows) if row.get("id"))

        def ticks(count: int) -> None:
            for tick in range(count):
                at = int(time.time() * 1000)
                for f in files:
                    key = f"bench-{time.time_ns()}-{f.stem}"
                    row = {"type": "message", "id": key, "parentId": tails[f], "timestamp": at,
                           "message": {"role": "user", "timestamp": at,
                                       "content": [{"type": "text", "text": f"work item update {tick}"}]}}
                    with f.open("a") as handle:
                        handle.write(json.dumps(row) + "\n")
                    tails[f] = key
                time.sleep(2.4)

        query = urllib.parse.urlencode(dict(viewer="bench", session="measure", p=pi[0]["paneId"]))
        scoped = Stream(port, "/api/stream?" + query, clients)
        assert scoped.ready.wait(12)
        time.sleep(3)
        before = sample()
        baseline = scoped.bytes
        ticks(10)
        after = sample()
        report("warm_active_pane_stream", before, after,
               app_bytes_per_s=round((scoped.bytes - baseline) / (after["t"] - before["t"])),
               active_pi=len(files), events=scoped.events)
        scoped.close()

        whole = Stream(port, "/api/stream?" + urllib.parse.urlencode(dict(viewer="bench", scope="session")), clients)
        assert whole.ready.wait(20)
        time.sleep(3)
        before = sample()
        baseline = whole.bytes
        ticks(10)
        after = sample()
        report("whole_session_active_stream", before, after,
               app_bytes_per_s=round((whole.bytes - baseline) / (after["t"] - before["t"])),
               active_pi=len(files), events=whole.events)
        whole.close()
        assert health()["streams"] == 0

        time.sleep(63)
        before = sample()
        time.sleep(12)
        report("after_idle_grace", before, sample())
        bench.out("final", rss_mib=proc(child.pid)["rss"], peak_mib=proc(child.pid)["peak"],
                  cache=health()["cache"])
    finally:
        for client in clients:
            try:
                client.close()
            except OSError:
                pass
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=5)
        subprocess.run(["tmux", "-S", str(sock), "kill-server"], capture_output=True)
    print(f"metrics: {root / 'metrics.jsonl'}", file=sys.stderr)
    return 0


class Stream:
    """An SSE client: counts bytes and events, keeps the first snapshot."""

    def __init__(self, port: int, path: str, registry: list) -> None:
        self.bytes = 0
        self.events: dict[str, int] = {}
        self.snapshot: dict = {}
        self.ready = threading.Event()
        self.socket = http.client.HTTPConnection("127.0.0.1", port, timeout=40)
        self.socket.request("GET", path)
        self.response = self.socket.getresponse()
        assert self.response.status == 200, self.response.status
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()
        registry.append(self)

    def read(self) -> None:
        try:
            while line := self.response.readline():
                self.bytes += len(line)
                if line.startswith(b"event: "):
                    name = line[7:].decode().strip()
                    self.events[name] = self.events.get(name, 0) + 1
                elif line.startswith(b"data: ") and not self.ready.is_set():
                    self.snapshot = json.loads(line[6:])
                    self.ready.set()
        except (OSError, ValueError, http.client.HTTPException):
            pass

    def close(self) -> None:
        if self.socket.sock is not None:
            self.socket.sock.shutdown(2)
        self.thread.join(timeout=3)
        self.socket.close()


if __name__ == "__main__":
    raise SystemExit(main())
