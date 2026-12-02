from copy import deepcopy

from backend import enhanced
from backend.adapter import solve, compile_request, validate_layout
from backend.schemas import PackInput, ValidateInput
from packvium import Packer


def source():
    return {"schema_version": 1,
        "containers": [{"id": "box", "dimensions": ["600", "400", "500"], "max_payload_g": "19500"}],
        "items": [
            {"id": "A", "dimensions": ["290", "160", "80"], "quantity": 9, "weight_g": "650"},
            {"id": "B", "dimensions": ["290", "130", "60"], "quantity": 24, "weight_g": "370"},
            {"id": "C", "dimensions": ["290", "60", "60"], "quantity": 12, "weight_g": "190"}],
        "configuration": {"search_mode": "enhanced", "time_limit_ms": 10000,
                          "minimum_support_ratio": "0.75", "alternatives": 1}}


def test_45_items_are_all_packed_and_valid_under_original_rules():
    raw = source()
    result = solve(PackInput.model_validate(raw))
    winner = result.solutions[0]
    assert winner.stats.packed_count == 45
    assert winner.stats.unpacked_count == 0
    assert result.optimality["code"] == "not_proven"
    assert len(result.termination["attempts"]) >= 2
    layout = {"containers": [{"id": c.id, "container_id": c.container_id,
        "placements": [{"id": p.id, "position": p.position, "orientation": p.orientation}
                       for p in c.placements]} for c in winner.containers]}
    assert validate_layout(ValidateInput.model_validate(
        {"schema_version": 1, "request": raw, "layout": layout})).valid


def test_alignment_never_relaxes_original_rotations_or_upright():
    raw = source()
    for item in raw["items"]:
        item.update(keep_upright=True, allowed_rotations=["LWH"])
    request, _ = compile_request(PackInput.model_validate(raw))
    before = deepcopy(raw)
    variants = list(enhanced.aligned_variants(request.items))
    assert variants
    for _, items in variants:
        for item, original in zip(items, request.items):
            assert set(item.allowed_rotations) <= set(original.allowed_rotations)
            assert item.keep_upright
    assert raw == before


def test_no_common_edge_has_general_fallback():
    raw = source()
    raw["items"] = [
        {"id": "one", "dimensions": ["10", "11", "12"], "weight_g": "1"},
        {"id": "two", "dimensions": ["13", "14", "15"], "weight_g": "1"}]
    result = solve(PackInput.model_validate(raw))
    assert result.solutions[0].stats.packed_count == 2
    assert len(result.termination["attempts"]) == 1


def test_failed_alignment_keeps_general_result(monkeypatch):
    class FailsOnlyAlignment:
        def __init__(self, config):
            self.packer = Packer(config)
        def pack(self, items, containers):
            if any(len(i.allowed_rotations) < 6 for i in items):
                raise ValueError("simulated refinement failure")
            return self.packer.pack(items, containers)
    monkeypatch.setattr(enhanced, "Packer", FailsOnlyAlignment)
    result = solve(PackInput.model_validate(source()))
    assert result.solutions[0].stats.packed_count == 40
    assert any(a["termination"] == "error" for a in result.termination["attempts"])


def test_old_request_defaults_to_balanced_and_tiny_budget_is_bounded():
    raw = source()
    del raw["configuration"]["search_mode"]
    assert PackInput.model_validate(raw).configuration.search_mode == "balanced"
    raw["configuration"].update(search_mode="enhanced", time_limit_ms=1)
    result = solve(PackInput.model_validate(raw))
    assert len(result.termination["attempts"]) == 1
