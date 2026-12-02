from copy import deepcopy
from itertools import count
import sys
from time import monotonic, sleep

from fastapi.testclient import TestClient
import pytest

from backend import adapter, jobs
from backend import app as app_module
from backend.app import MAX_BODY_BYTES, create_app
from backend.schemas import PackInput


def container(size=("20", "10", "10"), *, quantity=1, **rules):
    return {"id": "box", "quantity": quantity, "dimensions": list(size), **rules}


def item(id="cube", size=("10", "10", "10"), *, quantity=1, weight="2", **rules):
    return {"id": id, "quantity": quantity, "dimensions": list(size), "weight_g": weight, **rules}


def request(*items, box=None, **config):
    return {
        "schema_version": 1, "units": {"length": "mm", "weight": "g"},
        "items": list(items), "containers": [box or container()], "configuration": config,
    }


def placement(id, x="0", y="0", z="0", orientation="LWH"):
    return {"id": id, "position": [x, y, z], "orientation": orientation}


def edit(source, *placements):
    return {
        "schema_version": 1, "request": source,
        "layout": {"containers": [{"id": "box#1", "container_id": "box", "placements": list(placements)}]},
    }


@pytest.fixture
def client():
    with TestClient(create_app()) as test_client:
        yield test_client


def start(client, source):
    response = client.post("/api/pack", json=source)
    assert response.status_code == 202, response.text
    return response.json()["job_id"]


def wait_for(client, job_id, states):
    end = monotonic() + 12
    while monotonic() < end:
        response = client.get(f"/api/pack/{job_id}")
        assert response.status_code == 200, response.text
        output = response.json()
        if output["state"] in states:
            return output
        sleep(0.025)
    pytest.fail(f"{job_id} did not reach {states}")


def pack(client, source):
    job = wait_for(client, start(client, source), {"completed", "failed", "timed_out"})
    assert job["state"] == "completed", job
    return job["result"]


def validate(client, source, *placements):
    response = client.post("/api/validate", json=edit(source, *placements))
    assert response.status_code == 200, response.text
    return response.json()


def test_health_and_single_solve(client):
    assert client.get("/api/health").json()["engine_version"] == "1.12.0"
    assert "/api/validate" in client.get("/openapi.json").json()["paths"]
    result = pack(client, request(item(), box=container(("10", "10", "10"))))
    assert result["optimality"]["code"] == "proven_optimal"
    assert result["units"] == {"length": "mm", "weight": "g"}
    assert result["solutions"][0]["replay"] == {"source": "position_order", "placement_ids": ["cube#1"]}


def test_same_product_multiple_units(client):
    result = pack(client, request(item(quantity=2)))
    solution = result["solutions"][0]
    assert solution["stats"]["packed_count"] == 2
    assert solution["stats"]["utilization_ratio"] == "1.00000000"
    assert {tuple(p["position"]) for p in solution["containers"][0]["placements"]} == {("0", "0", "0"), ("10", "0", "0")}


def test_rotation_required_but_upright_can_prevent_it(client):
    pole = item("pole", ("4", "4", "15"))
    solution = pack(client, request(pole))["solutions"][0]
    placed = solution["containers"][0]["placements"][0]
    assert placed["dimensions"] == ["15", "4", "4"]
    assert placed["orientation"].startswith("H")
    refused = pack(client, request(dict(pole, keep_upright=True)))["solutions"][0]
    assert refused["stats"]["packed_count"] == 0
    assert refused["unpacked"][0]["reason"] == "rotation_restricted"
    assert refused["optimality"]["code"] != "proven_optimal"


def test_multibox_mixed_partial_and_instance_accounting(client):
    source = request(
        item(quantity=3), item("trim", ("4", "10", "10")), item("oversize", ("100", "100", "100")),
        box=container(("15", "10", "10"), quantity=3),
    )
    result = pack(client, source)
    assert result["status"] in {"best_found", "time_limit"}
    wanted = {"cube#1", "cube#2", "cube#3", "trim#1", "oversize#1"}
    for solution in result["solutions"]:
        case_ids = {c["id"] for c in solution["containers"]}
        assert len(case_ids) == 3
        placed_ids = [p["id"] for case in solution["containers"] for p in case["placements"]]
        all_ids = placed_ids + [u["id"] for u in solution["unpacked"]]
        assert set(all_ids) == wanted and len(all_ids) == len(wanted)
        assert solution["unpacked"][0]["reason"] == "no_compatible_container_dimensions"
        assert set(solution["replay"]["placement_ids"]) == set(placed_ids)


def test_payload_rejection_all_unpacked_is_success(client):
    solution = pack(client, request(item(weight="5"), box=container(max_payload_g="4")))["solutions"][0]
    assert solution["stats"]["packed_count"] == 0
    assert len(solution["unpacked"]) == 1
    assert solution["unpacked"][0]["reason"] == "payload_exceeded"


def test_fractional_geometry_and_weight_round_trip(client):
    source = request(item(size=("1.0000625", "2.5", "3.75"), weight="0.000000125", quantity=2),
                     box=container(("2.000125", "2.5", "3.75")))
    best = pack(client, source)["solutions"][0]
    first, second = best["containers"][0]["placements"]
    assert first["dimensions"] == ["1.0000625", "2.5", "3.75"]
    assert second["position"] == ["1.0000625", "0", "0"]
    assert best["stats"]["weight_g"] == "0.00000025"
    verified = validate(client, source, *(placement(p["id"], *p["position"], p["orientation"]) for p in (first, second)))
    assert verified["valid"]
    assert verified["stats"] == best["stats"]


@pytest.mark.parametrize(("item_rules", "top_position", "expected"), [
    ({}, "11", "insufficient_support"),
    ({"must_be_on_floor": True}, "10", "must_be_on_floor"),
    ({"stackable": False}, "10", "non_stackable"),
    ({"max_top_load_g": "1"}, "10", "top_load_exceeded"),
])
def test_stacking_rules_are_applied_to_native_solve_and_manual_edits(client, item_rules, top_position, expected):
    options = {"minimum_support_ratio": "0.9"} if expected == "insufficient_support" else {}
    source = request(item(quantity=2, **item_rules), box=container(("10", "10", "24")), **options)
    result = pack(client, source)["solutions"][0]
    assert result["stats"]["packed_count"] == (2 if expected == "insufficient_support" else 1)
    check = validate(client, source, placement("cube#1"), placement("cube#2", z=top_position))
    assert not check["valid"]
    affected = [entry for entry in check["issues"] if entry["code"] == expected]
    assert affected and any(entry["placement_ids"] for entry in affected)
    assert all(p["top_load_g"] is None for p in check["containers"][0]["placements"])


def test_valid_manual_stack_recalculates_load_and_support(client):
    q = request(item(quantity=2), box=container(("10", "10", "20")))
    verified = validate(client, q, placement("cube#1"), placement("cube#2", z="10"))
    assert verified["valid"]
    lower, upper = verified["containers"][0]["placements"]
    assert lower["top_load_g"] == "2" and upper["top_load_g"] == "0"
    assert float(lower["support_ratio"]) == float(upper["support_ratio"]) == 1


def test_clearance_has_wall_and_pair_margins(client):
    q = request(item(quantity=2, must_be_on_floor=True), box=container(("24", "12", "12")), clearance_mm="1")
    result = pack(client, q)
    assert any(warning.startswith("clearance_envelope_support:") for warning in result["warnings"])
    pair = result["solutions"][0]["containers"][0]["placements"]
    assert [p["position"] for p in pair] == [["1", "1", "1"], ["13", "1", "1"]]
    check = validate(client, q, placement("cube#1", "1", "1", "1"), placement("cube#2", "12", "1", "1"))
    assert {entry["code"] for entry in check["issues"]} == {"collision"}
    check = validate(client, q, placement("cube#1", "0", "1", "1"), placement("cube#2", "13", "1", "1"))
    assert check["issues"][0]["placement_ids"] == ["cube#1"]
    assert check["stats"]["packed_count"] == 2
    assert check["stats"]["packed_volume_mm3"] == "2000"


def test_manual_boundary_collision_orientation_and_payload(client):
    q = request(item(quantity=3, keep_upright=True), box=container(max_payload_g="5"))
    check = validate(client, q, placement("cube#1", orientation="LHW"), placement("cube#2"), placement("cube#3", x="30"))
    assert not check["valid"]
    issues = {entry["code"]: entry for entry in check["issues"]}
    assert set(issues["collision"]["placement_ids"]) == {"cube#1", "cube#2"}
    assert issues["outside_container"]["placement_ids"] == ["cube#3"]
    assert issues["forbidden_rotation"]["placement_ids"] == ["cube#1"]
    assert issues["payload_exceeded"]["container_id"] == "box#1"


def test_validation_catches_unknown_and_duplicate_instances(client):
    q = request(item(quantity=2), box=container(quantity=2))
    body = edit(q, placement("cube#1"), placement("missing#1"))
    body["layout"]["containers"].extend([
        {"id": "box#2", "container_id": "box", "placements": [placement("cube#1")]},
        {"id": "box#3", "container_id": "box", "placements": []},
    ])
    check = client.post("/api/validate", json=body).json()
    assert {entry["code"] for entry in check["issues"]} == {"unknown_item", "duplicate_item", "container_inventory_exceeded"}
    assert check["stats"]["packed_count"] == check["stats"]["unpacked_count"] == 1


@pytest.mark.parametrize("invalid", [
    lambda q: q.__setitem__("schema_version", True),
    lambda q: q.__setitem__("schema_version", 1.0),
    lambda q: q["items"][0]["dimensions"].__setitem__(0, 10.5),
    lambda q: q["items"][0]["dimensions"].__setitem__(0, "0.000001"),
    lambda q: q["items"][0]["dimensions"].__setitem__(0, "0"),
    lambda q: q["items"][0].__setitem__("quantity", True),
    lambda q: q["items"].append(deepcopy(q["items"][0])),
    lambda q: q["items"][0].__setitem__("dimensions", ["1000000"] * 3),
    lambda q: q["items"][0].update(dimensions=["600000"] * 3, quantity=2),
    lambda q: q["units"].__setitem__("weight", "kg"),
    lambda q: q["configuration"].__setitem__("minimum_support_ratio", "1.1"),
    lambda q: q["items"][0].update(keep_upright=True, allowed_rotations=["LHW"]),
])
def test_input_errors_before_solve_or_validation(client, invalid):
    q = request(item())
    invalid(q)
    for path, payload in (("/api/pack", q), ("/api/validate", edit(q))):
        response = client.post(path, json=payload)
        assert response.status_code == 422
        assert response.json()["detail"]["code"] == "invalid_request"
        assert "fields" in response.json()["detail"]


def test_request_body_is_bounded(client):
    response = client.post("/api/pack", headers={"Content-Type": "application/json"}, content=b" " * (MAX_BODY_BYTES + 1))
    assert response.status_code == 413


def test_validation_service_error_releases_slot(client, monkeypatch):
    def fail(_source):
        raise RuntimeError("request contents omitted from diagnostics")

    q = request(item())
    with monkeypatch.context() as patch:
        patch.setattr(app_module, "validate_layout", fail)
        response = client.post("/api/validate", json=edit(q, placement("cube#1")))
        assert response.status_code == 500
        assert response.json()["detail"]["code"] == "validation_error"
    assert validate(client, q, placement("cube#1"))["valid"]


def test_real_effort_limited_engine_returns_accounted_partial(client):
    q = request(item(quantity=2), item("trim", ("7", "7", "7")), box=container(("10", "10", "24")), effort_limit=1)
    result = pack(client, q)
    assert result["termination"]["code"] == "effort_limit"
    assert result["optimality"]["code"] != "proven_optimal"
    assert result["solutions"][0]["stats"]["packed_count"] > 0
    assert result["solutions"][0]["stats"]["unpacked_count"] > 0


def test_native_deadline_uses_real_engine_with_simulated_clock(monkeypatch):
    packer = adapter.Packer
    clock = count(0, 2_000_000)
    monkeypatch.setattr(adapter, "Packer", lambda config: packer(config, clock=lambda: next(clock)))
    q = request(item(quantity=100), box=container(("80", "80", "80")), time_limit_ms=1)
    result = adapter.solve(PackInput.model_validate(q))
    assert result.termination["code"] == "time_limit"
    assert result.optimality["code"] != "proven_optimal"
    stats = result.solutions[0].stats
    assert stats.packed_count + stats.unpacked_count == 100


def test_cancel_stops_real_process_and_releases_capacity(client, monkeypatch):
    monkeypatch.setattr(jobs, "worker_command", lambda: [sys.executable, "-c", "import time; time.sleep(30)"])
    q = request(item())
    first, second = start(client, q), start(client, q)
    wait_for(client, first, {"running"})
    wait_for(client, second, {"running"})
    process = client.app.state.jobs._jobs[first].process
    assert process.poll() is None
    busy = client.post("/api/pack", json=q)
    assert busy.status_code == 429 and busy.headers["Retry-After"] == "1"
    cancelled = client.delete(f"/api/pack/{first}").json()
    assert cancelled["state"] == "cancelled" and cancelled["result"] is None
    assert process.poll() is not None
    assert client.delete(f"/api/pack/{second}").json()["state"] == "cancelled"
    monkeypatch.undo()
    assert pack(client, q)["solutions"][0]["stats"]["packed_count"] == 1


def test_hard_timeout_and_failed_worker_are_separate_states(client, monkeypatch):
    q = request(item(), time_limit_ms=1)
    monkeypatch.setattr(jobs, "HARD_TIMEOUT_GRACE_SECONDS", 0.05)
    monkeypatch.setattr(jobs, "worker_command", lambda: [sys.executable, "-c", "import time; time.sleep(30)"])
    timed = wait_for(client, start(client, q), {"timed_out", "failed"})
    assert timed["state"] == "timed_out" and timed["error"]["code"] == "hard_timeout"

    monkeypatch.setattr(jobs, "HARD_TIMEOUT_GRACE_SECONDS", 5)
    monkeypatch.setattr(jobs, "worker_command", lambda: [sys.executable, "-c", "raise SystemExit(3)"])
    failed = wait_for(client, start(client, q), {"timed_out", "failed"})
    assert failed["state"] == "failed" and failed["error"]["code"] == "solver_error"

    monkeypatch.undo()
    assert pack(client, request(item()))["solutions"][0]["stats"]["packed_count"] == 1
