"""cmd-pallet-chain — unit tests (probe, chain parsing, pipe modes, template)."""
import importlib.util, json, os, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
BIN = os.path.join(HERE, "..", "bin", "cmd-pallet-chain.py")

spec = importlib.util.spec_from_file_location("cpc", BIN)
cpc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cpc)

def run(*argv):
    return subprocess.run([sys.executable, BIN, *argv], capture_output=True, text=True, timeout=120)

def test_probe_ok():
    r = run("--chain", "10-findings-persist", "--requirement", "t", "--dry-run", "--json")
    assert r.returncode == 0, r.stderr
    d = json.loads(r.stdout)
    assert d["status"] == "completed" and d["hops"][0]["type"] == "cmd"

def test_probe_missing_names_culprit():
    r = run("--chain", "real-nope-1,10-findings-persist,real-nope-2", "--requirement", "t", "--dry-run")
    assert r.returncode == 3
    assert "real-nope-1" in r.stderr and "real-nope-2" in r.stderr

def test_prose_hop_parens_commas():
    chain = "10-findings-persist,(delegate sub agents, scaffold the files),gotcha-coverage"
    r = run("--chain", chain, "--requirement", "t", "--dry-run", "--json")
    assert r.returncode == 0, r.stderr
    d = json.loads(r.stdout)
    assert len(d["hops"]) == 3
    assert d["hops"][1]["type"] == "prose" and "delegate sub agents" in d["hops"][1]["name"]

def test_pipe_modes():
    base = ("--chain", "10-findings-persist,gotcha-coverage", "--requirement", "t", "--dry-run", "--json")
    for mode in ("all", "one", "none"):
        r = run(*base, "--pipe", mode)
        assert r.returncode == 0
        assert json.loads(r.stdout)["pipeMode"] == mode

def test_template_exact():
    p = cpc.build_prompt("USER REQ", "PREV CTX", "INSTRUCTION")
    assert p.startswith("this is user requirement : USER REQ\nThis is previous context :\n<<<PREV_CONTEXT\nPREV CTX\nPREV_CONTEXT>>>")
    assert p.endswith("<<<INSTRUCTION\nINSTRUCTION\nINSTRUCTION>>>")

def test_requirement_always_present_every_hop():
    # dry-run hop2 prompt must contain requirement: build via module fn + outputs
    ctx = cpc.pipe_context(["out1"], "all")
    assert "out1" in ctx
    p = cpc.build_prompt("USER REQ", ctx, "INSTR")
    assert "USER REQ" in p  # verbatim requirement retained alongside piped context

def test_agent_whitelist():
    r = run("--chain", "10-findings-persist", "--requirement", "t", "--agent", "grok", "--dry-run")
    assert r.returncode == 2

def test_empty_requirement_rejected():
    r = run("--chain", "10-findings-persist", "--requirement", "  ", "--dry-run")
    assert r.returncode == 2


def test_tiny_timeout_is_clamped_to_floor():
    """K12 (rc124): callers passed --timeout 40/60/90; an agent hop cannot finish in that time."""
    assert cpc.effective_timeout(40) == cpc.MIN_TIMEOUT
    assert cpc.effective_timeout(90) == cpc.MIN_TIMEOUT
    assert cpc.effective_timeout(7200) == 7200


def test_tiny_timeout_warns_in_dry_run():
    r = run("--chain", "10-findings-persist", "--requirement", "t", "--dry-run", "--timeout", "60")
    assert r.returncode == 0 and "raised to" in r.stderr


def test_bad_min_timeout_env_does_not_crash():
    env = dict(os.environ, CMD_PALLET_CHAIN_MIN_TIMEOUT="abc")
    r = subprocess.run([sys.executable, "-c", f"import importlib.util as u;s=u.spec_from_file_location('c','{BIN}');m=u.module_from_spec(s);s.loader.exec_module(m);print(m.MIN_TIMEOUT)"], capture_output=True, text=True, env=env)
    assert r.returncode == 0 and r.stdout.strip() == "900"


# ── DYS-19: reviewer hop phase timing + typed failure ───────────────────────
# Fake `agy` / `pi` executables on PATH replay protocol events with sleeps.
import pytest

FIXTURE = os.path.join(HERE, "fixtures", "agy_stream_sample.jsonl")
PHASES = ("startup", "model_wait", "first_output", "runtime")
BUDGET_ENV = tuple(f"CMD_PALLET_BUDGET_{p}" for p in ("STARTUP", "MODEL_WAIT", "FIRST_OUTPUT"))
VERDICT = "VERDICT: APPROVE"


def agy_step(step_type, **extra):
    return {"event": "step_update", "step_update": {
        "conversation_id": "c1", "state": "ACTIVE", "step_type": step_type, **extra}}


AGY_INIT = {"event": "init", "conversation_id": "c1", "init": {"cwd": "/tmp/x"}}
AGY_USER = agy_step("user_input", state="DONE")
AGY_MODEL = agy_step("agent_response")
AGY_DELTA = agy_step("agent_response", text_delta=VERDICT)
AGY_RESULT = {"event": "result", "result": {
    "conversation_id": "c1", "status": "SUCCESS", "response": VERDICT + "\n"}}

PI_SESSION = {"type": "session", "version": 3, "id": "s1", "cwd": "/tmp/x"}
PI_USER_START = {"type": "message_start", "message": {"role": "user", "content": []}}
PI_USER_END = {"type": "message_end", "message": {"role": "user", "content": []}}
PI_START = {"type": "message_start", "message": {
    "role": "assistant", "content": [], "stopReason": "pending"}}
PI_DELTA = {"type": "message_update", "assistantMessageEvent": {
    "type": "text_delta", "contentIndex": 0, "delta": VERDICT}}
PI_END = {"type": "message_end", "message": {
    "role": "assistant", "content": [{"type": "text", "text": VERDICT}], "stopReason": "stop"}}
PI_ERROR_MSG = {"role": "assistant", "content": [], "stopReason": "error",
                "errorMessage": "429: Insufficient balance or no resource package"}


def out(ev):
    return ("out", ev)


def sleep(sec):
    return ("sleep", sec)


HANG = sleep(30)

FAKE_CLI = """#!{python}
import json, sys, time
for op, arg in json.loads({steps!r}):
    if op == "out":
        print(json.dumps(arg), flush=True)
    elif op == "err":
        print(arg, file=sys.stderr, flush=True)
    elif op == "sleep":
        time.sleep(arg)
    elif op == "exit":
        sys.exit(arg)
"""


@pytest.fixture
def fake_cli(tmp_path, monkeypatch):
    for key in BUDGET_ENV:
        monkeypatch.delenv(key, raising=False)
    bindir = tmp_path / "bin"
    bindir.mkdir()
    monkeypatch.setenv("PATH", f"{bindir}{os.pathsep}{os.environ['PATH']}")

    def install(name, *steps):
        exe = bindir / name
        exe.write_text(FAKE_CLI.format(python=sys.executable, steps=json.dumps(steps)))
        exe.chmod(0o755)

    return install


def hop(agent, tmp_path, timeout=8, **kwargs):
    rc, output, record = cpc.run_agent(agent, "review this", str(tmp_path), timeout, **kwargs)
    assert set(record["phases"]) == set(PHASES)
    return rc, output, record


def assert_timeout(rc, record, phase, limit, budget_sec):
    assert rc == 124
    failure = record["failure"]
    assert (failure["type"], failure["phase"], failure["limit"], failure["budgetSec"]) == (
        "reviewer_timeout", phase, limit, budget_sec)
    at = PHASES.index(phase)
    for done in PHASES[:at]:
        assert record["phases"][done] >= 0, done
    for later in PHASES[at + 1:]:
        assert record["phases"][later] is None, later


def test_silent_reviewer_times_out_in_startup(fake_cli, tmp_path):
    fake_cli("agy", HANG)
    rc, _, record = hop("agy", tmp_path, budgets={"startup": 1})
    assert_timeout(rc, record, "startup", "phase", 1)


def test_stderr_noise_does_not_advance_phase(fake_cli, tmp_path):
    fake_cli("agy", ("err", "Loading extensions..."), sleep(0.3), ("err", "warning: noisy"), HANG)
    rc, _, record = hop("agy", tmp_path, budgets={"startup": 1})
    assert_timeout(rc, record, "startup", "phase", 1)


def test_init_and_user_input_then_hang_is_model_wait(fake_cli, tmp_path):
    fake_cli("agy", out(AGY_INIT), out(AGY_USER), HANG)
    rc, _, record = hop("agy", tmp_path, budgets={"startup": 5, "model_wait": 1})
    assert_timeout(rc, record, "model_wait", "phase", 1)


def test_response_without_text_then_hang_is_first_output(fake_cli, tmp_path):
    fake_cli("agy", out(AGY_INIT), out(AGY_MODEL), HANG)
    rc, _, record = hop("agy", tmp_path,
                        budgets={"startup": 5, "model_wait": 5, "first_output": 1})
    assert_timeout(rc, record, "first_output", "phase", 1)


def test_text_then_hang_is_runtime_total_limit(fake_cli, tmp_path):
    fake_cli("agy", out(AGY_INIT), out(AGY_MODEL), out(AGY_DELTA), HANG)
    rc, _, record = hop("agy", tmp_path, timeout=3,
                        budgets={"startup": 5, "model_wait": 5, "first_output": 1})
    assert_timeout(rc, record, "runtime", "total", 3)


def test_no_phase_budgets_only_total_timeout_kills(fake_cli, tmp_path):
    fake_cli("agy", out(AGY_INIT), HANG)
    rc, _, record = hop("agy", tmp_path, timeout=2)
    assert_timeout(rc, record, "model_wait", "total", 2)


def test_budgets_are_per_phase_and_phases_are_timed(fake_cli, tmp_path):
    """Slow but live reviewer: each budget counts from its own phase start, not from spawn."""
    fake_cli("agy", sleep(1.2), out(AGY_INIT), sleep(1.2), out(AGY_MODEL),
             sleep(1.2), out(AGY_DELTA), sleep(1.2), out(AGY_RESULT))
    rc, output, record = hop("agy", tmp_path,
                             budgets={"startup": 2.2, "model_wait": 2.2, "first_output": 2.2})
    assert rc == 0 and output == VERDICT and record["failure"] is None
    for phase in PHASES:
        assert 0.9 <= record["phases"][phase] < 2.2, phase


def test_full_agy_stream_returns_only_verdict(fake_cli, tmp_path):
    fake_cli("agy", out(AGY_INIT), out(AGY_USER), out(AGY_MODEL), out(AGY_DELTA), out(AGY_RESULT))
    rc, output, record = hop("agy", tmp_path)
    assert rc == 0
    assert output == VERDICT
    assert record["failure"] is None
    for phase in PHASES:
        assert record["phases"][phase] >= 0, phase


def test_agy_exit_zero_without_result_is_no_verdict(fake_cli, tmp_path):
    fake_cli("agy", out(AGY_INIT), out(AGY_MODEL))
    _, output, record = hop("agy", tmp_path)
    assert record["failure"]["type"] == "reviewer_no_verdict"
    assert "conversation_id" not in output


def test_full_pi_stream_returns_only_verdict(fake_cli, tmp_path):
    fake_cli("pi", out(PI_SESSION), out(PI_USER_START), out(PI_USER_END),
             out(PI_START), out(PI_DELTA), out(PI_END))
    rc, output, record = hop("pi", tmp_path)
    assert rc == 0
    assert output == VERDICT
    assert record["failure"] is None
    for phase in PHASES:
        assert record["phases"][phase] >= 0, phase


def test_pi_assistant_error_is_reviewer_exit_with_model_error(fake_cli, tmp_path):
    fake_cli("pi", out(PI_SESSION),
             out({"type": "message_start", "message": PI_ERROR_MSG}),
             out({"type": "message_end", "message": PI_ERROR_MSG}),
             ("exit", 1))
    rc, _, record = hop("pi", tmp_path)
    assert rc == 1
    assert record["failure"]["type"] == "reviewer_exit"
    assert record["failure"]["phase"] in ("model_wait", "first_output")
    assert "Insufficient balance" in json.dumps(record["failure"])


def test_pi_session_then_hang_is_model_wait(fake_cli, tmp_path):
    fake_cli("pi", out(PI_SESSION), out(PI_USER_START), out(PI_USER_END), HANG)
    rc, _, record = hop("pi", tmp_path, budgets={"startup": 5, "model_wait": 1})
    assert_timeout(rc, record, "model_wait", "phase", 1)


def fixture_lines():
    with open(FIXTURE) as f:
        return f.read().splitlines()


def test_classify_real_agy_stream():
    """Fixture = real agy 1.5.18 `--output-format stream-json` run with one tool call."""
    got = [cpc.classify_event("agy", line) for line in fixture_lines()]
    trailing_newline_delta = got.pop(-2)  # DONE step, text_delta "\n": no constraint beyond kind
    assert trailing_newline_delta in ("model", "text")
    assert got == ["ready", None, None, "model", "model", "model", "text", "final"]


def test_classify_pi_events():
    events = (PI_SESSION, PI_USER_START, PI_USER_END, PI_START, PI_DELTA, PI_END)
    got = [cpc.classify_event("pi", json.dumps(ev)) for ev in events]
    assert got == ["ready", None, None, "model", "text", "final"]


@pytest.mark.parametrize("agent", ["agy", "pi"])
@pytest.mark.parametrize("line", ["", "warning: noisy stderr", "42", "[1]", "{\"broken\""])
def test_classify_ignores_non_protocol_lines(agent, line):
    assert cpc.classify_event(agent, line) is None


def test_extract_final_agy_event_shape_returns_verdict_only():
    raw = "\n".join(fixture_lines()) + "\n"
    assert cpc.extract_final(raw=raw, agent="agy") == VERDICT


def test_extract_final_agy_without_result_never_returns_raw_tail():
    raw = "\n".join(fixture_lines()[:-1]) + "\n"
    final = cpc.extract_final(raw=raw, agent="agy")
    assert "conversation_id" not in final and "step_update" not in final


def run_failing_chain(tmp_path, **env_extra):
    logs = tmp_path / "logs"
    r = subprocess.run(
        [sys.executable, BIN, "--chain", "(review it)", "--requirement", "t", "--agent", "agy",
         "--workdir", str(tmp_path), "--log-dir", str(logs), "--json"],
        capture_output=True, text=True, timeout=30, env=dict(os.environ, **env_extra))
    (run_dir,) = logs.iterdir()
    run_meta = json.loads((run_dir / "run.meta.json").read_text())
    (hop_meta_path,) = run_dir.glob("01-*.meta.json")
    return r, run_meta, json.loads(hop_meta_path.read_text())


def assert_failure_recorded(r, run_meta, hop_meta, failure_type):
    assert r.returncode == 4, r.stderr
    assert run_meta["status"] != "running"
    for record in (json.loads(r.stdout)["hops"][0], run_meta["hops"][0], hop_meta):
        assert record["failure"]["type"] == failure_type
        assert record["failure"]["phase"] == "model_wait"
        assert record["phases"]["startup"] >= 0
    die_line = r.stderr.strip().splitlines()[-1]
    assert "model_wait" in die_line


def test_main_failure_finalizes_run_meta_with_phase(fake_cli, tmp_path):
    fake_cli("agy", out(AGY_INIT), ("exit", 1))
    r, run_meta, hop_meta = run_failing_chain(tmp_path)
    assert_failure_recorded(r, run_meta, hop_meta, "reviewer_exit")


def test_main_honours_phase_budget_env(fake_cli, tmp_path):
    fake_cli("agy", out(AGY_INIT), sleep(6), ("exit", 1))
    r, run_meta, hop_meta = run_failing_chain(tmp_path, CMD_PALLET_BUDGET_MODEL_WAIT="1")
    assert_failure_recorded(r, run_meta, hop_meta, "reviewer_timeout")
    assert hop_meta["failure"]["limit"] == "phase"
