#!/usr/bin/env python3
"""
cmd-pallet-chain — shell-native chain runner over cmd-pallet commands.

Mandate (flow/findings/2026-09-05_cmd-pallet-chain-mandate.md — user verbatim):
  - Python, entirely run on shell.
  - Each hop invokes the cli-agent (pi default | agy) via `pi -p <prompt>`.
  - Step instructions LOADED DYNAMICALLY via cmd-pallet CLI (read/run) — never
    stored in this repo.
  - Pre-flight probe: every chain cmd must resolve in cmd-pallet, else
    immediate error naming exactly what failed.
  - Pipe modes: pipe-all (default) | pipe-one | pipe-none.
  - User verbatim initial request ALWAYS carried through every hop.
  - Prompt template (exact):
      this is user requirement : <user input>
      This is previous context : <...previous context , pipe>

      <cmd pallet result , automate expand on itself>

Usage:
  cmd-pallet-chain --chain "a,b,...,z" --requirement "<user input>" \
      [--agent pi|agy] [--pipe all|one|none] [--workdir DIR] [--dry-run] [--json]
  Chain items: comma-separated. Items starting with '/' or matching a cmd-pallet
  command = cmd hop (dynamically loaded); any other item = literal prose hop
  (passed as-is in the prompt, e.g. "delegate sub agents to ...").

Per-phase budgets (optional, seconds; default off — only --timeout kills):
  CMD_PALLET_BUDGET_STARTUP, CMD_PALLET_BUDGET_MODEL_WAIT, CMD_PALLET_BUDGET_FIRST_OUTPUT

Exit codes: 0 ok; 2 usage; 3 probe failure (names missing cmds); 4 agent hop failure.
"""

import argparse
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone

DEFAULT_TIMEOUT = int(os.environ.get("CMD_PALLET_CHAIN_TIMEOUT", "3600"))  # 1h per hop
# An agent hop (agy/pi cold start + review) cannot finish in 40-100s; callers passing such
# values got rc124 with no verdict (K12). Floor protects against it; override via env.
try:
    MIN_TIMEOUT = int(os.environ.get("CMD_PALLET_CHAIN_MIN_TIMEOUT", "900"))
except ValueError:
    MIN_TIMEOUT = 900


def effective_timeout(requested: int) -> int:
    """Clamp a too-small per-hop --timeout up to MIN_TIMEOUT (warns on stderr)."""
    if requested < MIN_TIMEOUT:
        print(f"cmd-pallet-chain: --timeout {requested}s too small for an agent hop; "
              f"raised to {MIN_TIMEOUT}s (CMD_PALLET_CHAIN_MIN_TIMEOUT)", file=sys.stderr)
        return MIN_TIMEOUT
    return requested


# Agent hop phases, in order. A protocol event moves the hop forward; stderr never does.
PHASES = ("startup", "model_wait", "first_output", "runtime")
BUDGETED_PHASES = PHASES[:3]
EVENT_PHASE = {"ready": 1, "model": 2, "text": 3, "final": 3}
KILL_GRACE = 10  # seconds between SIGTERM and SIGKILL


def die(code: int, msg: str) -> "None":
    print(f"cmd-pallet-chain: {msg}", file=sys.stderr)
    sys.exit(code)


def cmd_pallet() -> str:
    """Resolve the cmd-pallet CLI binary (repo bin/ first, then PATH)."""
    here = os.path.dirname(os.path.abspath(__file__))
    local = os.path.join(here, "..", "bin", "cmd-pallet.js")
    if os.path.exists(local):
        return local
    on_path = shutil.which("cmd-pallet")
    if on_path:
        return on_path
    die(3, "cmd-pallet CLI not found (repo bin/cmd-pallet.js nor PATH)")


def read_command(pallet: str, name: str) -> "dict | None":
    """cmd-pallet read <name> → dict; None if not found.
    CRITICAL (investigator-B P6): `cmd-pallet read --json` via PIPE silently truncates
    at ~16KB — nondeterministic flush race (bin/cmd-pallet.js process.exit() before
    pipe drain). Redirect stdout to a TEMP FILE instead (full content guaranteed;
    verified 26,269 bytes clean where piped runs got 8-16KB)."""
    import tempfile
    try:
        with tempfile.NamedTemporaryFile(mode="w+", suffix=".md", delete=False) as tf:
            tmp = tf.name
        r = subprocess.run(
            [pallet, "read", name],
            stdout=open(tmp, "w"),
            stderr=subprocess.DEVNULL,
            timeout=60,
        )
        text = open(tmp).read()
        os.unlink(tmp)
    except subprocess.TimeoutExpired:
        return None
    if r.returncode != 0 or not text.strip():
        return None
    if not text.startswith("#") and "Command not found" in text:
        return None
    desc = ""
    hint = ""
    for line in text.splitlines()[:4]:
        if line.startswith("description:"):
            desc = line.split(":", 1)[1].strip()
        if line.startswith("argument-hint:"):
            hint = line.split(":", 1)[1].strip()
    return {"name": name, "description": desc, "argumentHint": hint, "content": text}


def probe_chain(pallet: str, chain: "list[str]") -> "tuple[list[dict|None], list[str]]":
    """Probe every cmd hop. Returns (loaded, missing). Prose hops → None entry."""
    loaded, missing = [], []
    for item in chain:
        name = item.strip().lstrip("/")
        if name.startswith("("):  # explicit prose marker "(text)"
            loaded.append(None)
            continue
        doc = read_command(pallet, name)
        if doc is None:
            missing.append(item)
            loaded.append(None)
        else:
            loaded.append(doc)
    return loaded, missing


def build_prompt(requirement: str, context: str, instruction: str) -> str:
    """Exact mandate template. Instruction = dynamically loaded cmd content or prose hop.
    Slash-expansion guard (probed 2026-09-05: agy expands when a PROMPT LINE starts
    with /cmd; mid-prose stays literal): context + instruction are wrapped in
    fenced blocks so no embedded line is ever a prompt-starting slash line."""
    return (
        f"this is user requirement : {requirement}\n"
        f"This is previous context :\n<<<PREV_CONTEXT\n{context}\nPREV_CONTEXT>>>\n\n"
        f"<<<INSTRUCTION\n{instruction}\nINSTRUCTION>>>"
    )


def _parse_event(line: str) -> "dict | None":
    try:
        ev = json.loads(line)
    except (ValueError, RecursionError):
        return None
    return ev if isinstance(ev, dict) else None


def _as_dict(value) -> dict:
    return value if isinstance(value, dict) else {}


def classify_event(agent: str, line: str) -> "str | None":
    """One stdout line → "ready" | "model" | "text" | "final" | None (not a progress event)."""
    ev = _parse_event(line)
    if ev is None:
        return None
    if agent == "agy":
        kind = ev.get("event")
        if kind == "init":
            return "ready"
        if kind == "result":
            return "final"
        if kind == "step_update":
            step = _as_dict(ev.get("step_update"))
            if step.get("text_delta"):
                return "text"
            if step.get("step_type") in ("agent_response", "tool"):
                return "model"
        return None
    kind = ev.get("type")
    if kind == "session":
        return "ready"
    if kind == "message_update":
        return "text" if _as_dict(ev.get("assistantMessageEvent")).get("type") == "text_delta" else None
    msg = _as_dict(ev.get("message"))
    if msg.get("role") != "assistant":
        return None
    if kind == "message_start":
        return "model"
    if kind == "message_end" and msg.get("stopReason") != "error":
        return "final"
    return None


def model_error(raw: str, agent: str) -> "str | None":
    """Last error text the model / agent reported on its protocol stream."""
    error = None
    for line in raw.splitlines():
        ev = _parse_event(line)
        if ev is None:
            continue
        if agent == "pi":
            error = _as_dict(ev.get("message")).get("errorMessage") or error
        elif ev.get("event") == "result":
            result = _as_dict(ev.get("result"))
            if str(result.get("status") or "SUCCESS").upper() != "SUCCESS":
                error = result.get("error") or result.get("response") or result.get("status")
    return str(error) if error else None


def phase_budgets(budgets: "dict | None" = None) -> "dict[str, float]":
    """Per-phase budgets: env CMD_PALLET_BUDGET_<PHASE>, overridden by the argument."""
    merged = {}
    for phase in BUDGETED_PHASES:
        value = (budgets or {}).get(phase)
        if value is None:
            value = os.environ.get(f"CMD_PALLET_BUDGET_{phase.upper()}") or None
        if value is None:
            continue
        try:
            seconds = float(value)
        except ValueError:
            seconds = 0.0
        if seconds > 0:
            merged[phase] = seconds
        else:
            print(f"cmd-pallet-chain: ignoring invalid {phase} budget {value!r}", file=sys.stderr)
    return merged


class PhaseClock:
    """Monotonic per-phase timing, advanced by the stdout reader thread."""

    def __init__(self):
        self.lock = threading.Lock()
        self.index = 0
        self.started = [time.monotonic()]  # start time of each phase reached
        self.frozen = False  # set on kill: late events must not move the failing phase

    def advance(self, kind: "str | None") -> None:
        target = EVENT_PHASE.get(kind, 0)
        with self.lock:
            now = time.monotonic()
            while not self.frozen and self.index < target:
                self.index += 1
                self.started.append(now)

    def durations(self, end: float) -> "dict[str, float | None]":
        marks = self.started + [max(end, self.started[-1])]
        return {phase: round(marks[i + 1] - marks[i], 3) if i <= self.index else None
                for i, phase in enumerate(PHASES)}


def _signal_group(proc: "subprocess.Popen", sig: int) -> None:
    try:
        os.killpg(proc.pid, sig)
    except ProcessLookupError:
        pass


def _join_all(threads: "list[threading.Thread]", seconds: float) -> None:
    deadline = time.monotonic() + seconds
    for thread in threads:
        thread.join(max(0.0, deadline - time.monotonic()))


def _kill_group(proc: "subprocess.Popen", readers: "list[threading.Thread]") -> None:
    """SIGTERM → grace → SIGKILL on the whole process group, then drain the readers."""
    deadline = time.monotonic() + KILL_GRACE
    _signal_group(proc, signal.SIGTERM)
    try:
        proc.wait(timeout=KILL_GRACE)
    except subprocess.TimeoutExpired:
        pass
    _join_all(readers, max(0.0, deadline - time.monotonic()))
    if proc.poll() is None or any(t.is_alive() for t in readers):
        _signal_group(proc, signal.SIGKILL)
    proc.wait()
    _join_all(readers, 5)


def run_agent(agent: str, prompt: str, workdir: str, timeout: int,
              log_base: "str | None" = None,
              budgets: "dict | None" = None) -> "tuple[int, str, dict]":
    """Invoke cli-agent on the shell. Returns (rc, final verdict, record).
    record = {"phases": {phase: seconds | None}, "failure": None | {type, phase,
    limit, budgetSec[, error]}}. rc 124 = killed on the total timeout or a phase budget.
    pi: plain `pi -p --mode json` — investigator-B P2/P4: json mode STREAMS (NDJSON,
    crash-safe partials); text mode flushes only at exit (kill = total loss).
    Final text = last assistant message_end content. No -ne (user mandate).
    agy: `--print-timeout 240m0s --output-format stream-json` (P3: streams;
    result.result.response = final) + `--disable-slash-commands` (investigator-A:
    hop instructions embed literal '# /cmd' lines — prevent slash expansion).
    P5: process group (start_new_session) + SIGTERM→SIGKILL escalation → no
    orphaned 240min agents when the chain runner dies.
    P7: prompt >100KB → stdin (pi merges piped stdin into prompt)."""
    if agent == "pi":
        argv = ["pi", "-p", "--mode", "json"]
        stdin_data = None
        if len(prompt) > 100_000:
            stdin_data = prompt  # off-argv (E2BIG guard); pi merges stdin into prompt
        else:
            argv.append(prompt)
    elif agent == "agy":
        argv = ["agy", "--print-timeout", "240m0s", "--output-format", "stream-json",
                "-p", prompt]
        stdin_data = None
    else:
        die(2, f"unsupported cli-agent '{agent}' (currently just pi / agy)")

    budgets = phase_budgets(budgets)
    clock = PhaseClock()
    total_deadline = clock.started[0] + timeout
    proc = subprocess.Popen(
        argv, cwd=workdir,
        stdin=subprocess.PIPE if stdin_data is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
        start_new_session=True,  # P5: own process group
    )

    lines: "list[str]" = []
    errors: "list[str]" = []

    def tee(stream, sink: "list[str]", path: "str | None", protocol: bool):
        fh = None
        try:
            for line in stream:
                if protocol:
                    clock.advance(classify_event(agent, line))
                sink.append(line)
                if path:
                    fh = fh or open(path, "a")
                    fh.write(line)
                    fh.flush()
        finally:
            if fh:
                fh.close()

    readers = [
        threading.Thread(target=tee, daemon=True, args=(
            proc.stdout, lines, f"{log_base}.ndjson" if log_base else None, True)),
        threading.Thread(target=tee, daemon=True, args=(
            proc.stderr, errors, f"{log_base}.stderr.log" if log_base else None, False)),
    ]
    for reader in readers:
        reader.start()

    if stdin_data is not None:
        def feed():  # own thread: a child that never reads must not block the deadlines
            try:
                proc.stdin.write(stdin_data)
                proc.stdin.close()
            except (BrokenPipeError, ValueError):
                pass
        threading.Thread(target=feed, daemon=True).start()

    killed = None  # (limit, budgetSec)
    while proc.poll() is None:
        with clock.lock:
            now = time.monotonic()
            deadline, limit, budget = total_deadline, "total", timeout
            phase_budget = budgets.get(PHASES[clock.index])
            if phase_budget is not None and clock.started[-1] + phase_budget < deadline:
                deadline, limit, budget = clock.started[-1] + phase_budget, "phase", phase_budget
            if now >= deadline:
                killed = (limit, budget)
                clock.frozen = True
        if killed:
            break
        try:
            proc.wait(timeout=min(0.05, deadline - now))
        except subprocess.TimeoutExpired:
            pass

    ended = time.monotonic()
    if killed:
        _kill_group(proc, readers)
        rc = 124
    else:
        _join_all(readers, 5)
        rc = proc.returncode

    raw = "".join(list(lines))
    final = extract_final(raw, agent)
    failure = None
    if killed or rc != 0 or not final:
        failure = {
            "type": "reviewer_timeout" if killed else "reviewer_exit" if rc != 0 else "reviewer_no_verdict",
            "phase": PHASES[clock.index],
            "limit": killed[0] if killed else None,
            "budgetSec": killed[1] if killed else None,
        }
        if not killed:
            error = model_error(raw, agent) or "".join(list(errors)).strip()[-2000:]
            if error:
                failure["error"] = error
    return rc, final, {"phases": clock.durations(ended), "failure": failure}


def extract_final(raw: str, agent: str) -> str:
    """Final verdict from the NDJSON stream (investigator-B P2/P3); "" if there is none."""
    last_text = ""
    for line in raw.splitlines():
        ev = _parse_event(line)
        if ev is None:
            continue
        if agent == "pi":
            msg = _as_dict(ev.get("message"))
            if ev.get("type") != "message_end" or msg.get("role") != "assistant":
                continue
            if msg.get("stopReason") == "error":
                last_text = ""  # earlier text was not the verdict
                continue
            parts = "".join(
                c.get("text", "") for c in (msg.get("content") or [])
                if isinstance(c, dict)
            )
            if parts.strip():
                last_text = parts
        elif agent == "agy" and ev.get("event") == "result":
            result = _as_dict(ev.get("result"))
            if str(result.get("status") or "SUCCESS").upper() == "SUCCESS":
                last_text = str(result.get("response") or "") or last_text
    return last_text.strip()


def pipe_context(outputs: "list[str]", mode: str) -> str:
    if mode == "none":
        return "<none>"
    if mode == "one":
        return outputs[-1] if outputs else "<none — first hop>"
    return "\n---\n".join(
        f"[hop {i+1} output]\n{o}" for i, o in enumerate(outputs)
    ) if outputs else "<none — first hop>"


def main() -> int:
    ap = argparse.ArgumentParser(prog="cmd-pallet-chain")
    ap.add_argument("--chain", required=True,
                    help="comma-separated chain: cmd-pallet cmd names and/or (prose hops)")
    ap.add_argument("--requirement", required=True,
                    help="user verbatim initial request (retained through ALL hops)")
    ap.add_argument("--agent", default="pi", choices=["pi", "agy"])
    ap.add_argument("--pipe", default="all", choices=["all", "one", "none"],
                    dest="pipe_mode")
    ap.add_argument("--workdir", default=os.getcwd())
    ap.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT)
    ap.add_argument("--dry-run", action="store_true",
                    help="probe + print prompts, do not invoke agents")
    ap.add_argument("--log-dir", default=None,
                    help="store full run logs here (default: .cmd-pallet-chain-logs/ under workdir; every hop gets prompt+output+meta files)")
    ap.add_argument("--json", action="store_true", help="machine-readable run report")
    args = ap.parse_args()
    args.timeout = effective_timeout(args.timeout)

    chain_raw = args.chain
    chain: "list[str]" = []
    # split on commas NOT inside (prose hop) parens
    depth = 0
    cur = ""
    for ch in chain_raw:
        if ch == "(" :
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        if ch == "," and depth == 0:
            chain.append(cur.strip())
            cur = ""
        else:
            cur += ch
    if cur.strip():
        chain.append(cur.strip())
    chain = [c for c in chain if c]
    if not chain:
        die(2, "empty chain")
    if not args.requirement.strip():
        die(2, "empty requirement (user verbatim initial request is mandatory)")

    pallet = cmd_pallet()
    loaded, missing = probe_chain(pallet, chain)
    if missing:
        die(3, "chain probe FAILED — not available in cmd-pallet: "
              + ", ".join(f"'{m}'" for m in missing)
              + " (fix names or sync catalog; nothing was executed)")

    report = {
        "chain": chain,
        "agent": args.agent,
        "pipeMode": args.pipe_mode,
        "requirement": args.requirement,
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "hops": [],
    }

    # ── Log store: one run dir, per-hop files (prompt / output / meta) ──────────
    log_root = args.log_dir or os.path.join(args.workdir, ".cmd-pallet-chain-logs")
    run_stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    run_log_dir = os.path.join(log_root, run_stamp)
    os.makedirs(run_log_dir, exist_ok=True)

    # run-level summary log (P8: running state written at start, below)
    with open(os.path.join(run_log_dir, "run.meta.json"), "w") as f:
        json.dump({**report, "status": "running"}, f, indent=2)

    def write_hop_log(idx: int, name: str, prompt: str, rc: "int|None", output: str, extra: dict):
        safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in name)[:60] or "hop"
        base = os.path.join(run_log_dir, f"{idx+1:02d}-{safe}")
        with open(base + ".prompt.md", "w") as f:
            f.write(prompt)
        if output is not None:
            with open(base + ".output.md", "w") as f:
                f.write(output)
        meta = {"hop": idx + 1, "name": name, "exitCode": rc, "promptChars": len(prompt),
                "outputChars": len(output or ""), "loggedAt": datetime.now(timezone.utc).isoformat(), **extra}
        with open(base + ".meta.json", "w") as f:
            json.dump(meta, f, indent=2)
        return meta

    def finalize_run(status: str):
        """Replace the "running" run.meta.json with the end state (success or failure)."""
        report["status"] = status
        report["finishedAt"] = datetime.now(timezone.utc).isoformat()
        report["logDir"] = run_log_dir
        with open(os.path.join(run_log_dir, "run.meta.json"), "w") as f:
            json.dump(report, f, indent=2)
        with open(os.path.join(run_log_dir, "requirement.verbatim.md"), "w") as f:
            f.write(args.requirement)

    outputs: "list[str]" = []
    for idx, item in enumerate(chain):
        name = item.lstrip("/")
        doc = loaded[idx]
        if doc is not None:
            instruction = (
                f"# /{name} (loaded dynamically from cmd-pallet)\n"
                f"{doc.get('content') or ''}"
            )
        else:
            instruction = f"# (prose hop)\n{item}"
        prompt = build_prompt(args.requirement, pipe_context(outputs, args.pipe_mode), instruction)

        if args.dry_run:
            meta = write_hop_log(idx, name, prompt, None, None, {"type": "cmd" if doc else "prose", "dryRun": True})
            report["hops"].append(meta)
            print(f"[dry-run] hop {idx+1}: {name} — prompt {len(prompt)} chars", file=sys.stderr)
            continue

        hop_t0 = time.time()
        safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in name)[:60] or "hop"
        log_base = os.path.join(run_log_dir, f"{idx+1:02d}-{safe}")
        # P8: heartbeat meta BEFORE spawn — killed chain leaves inspectable state
        with open(log_base + ".meta.json", "w") as f:
            json.dump({"hop": idx + 1, "name": name, "status": "running",
                       "pid": os.getpid(), "agent": args.agent,
                       "startedAt": datetime.now(timezone.utc).isoformat()}, f, indent=2)
        rc, out, record = run_agent(args.agent, prompt, args.workdir, args.timeout, log_base=log_base)
        failure = record["failure"]
        duration = round(time.time() - hop_t0, 2)
        outputs.append(out if out.strip() else f"<hop {idx+1} produced no output>")
        meta = write_hop_log(idx, name, prompt, rc, out, {
            "type": "cmd" if doc else "prose", "agent": args.agent, "durationSec": duration,
            "status": "failed" if failure else "done", **record})
        report["hops"].append({
            "hop": idx + 1, "name": name,
            "type": "cmd" if doc else "prose",
            "exitCode": rc, "outputChars": len(out), "durationSec": duration,
            **record,
        })
        print(f"[hop {idx+1}/{len(chain)}] {name}: rc={rc} out={len(out)}c {duration}s → {meta['promptChars'] and ''}{run_log_dir}", file=sys.stderr)
        if failure:
            report["failedHop"] = idx + 1
            finalize_run("failed")
            if args.json:
                print(json.dumps(report, indent=2))
            why = f"{failure['type']} in phase {failure['phase']}"
            if failure["limit"]:
                why += f" ({failure['limit']} limit {failure['budgetSec']:g}s)"
            if failure.get("error"):
                why += f": {' '.join(failure['error'].split())[-300:]}"
            die(4, f"hop {idx+1} ('{name}') agent exited {rc}, {why} — chain aborted "
                   f"(previous outputs retained in report; logs {run_log_dir})")

    finalize_run("completed")
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"\n=== FINAL HOP OUTPUT ===\n{(outputs[-1] if outputs else '')}\n\n[logs] {run_log_dir}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
