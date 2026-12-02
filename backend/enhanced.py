"""Bounded common-edge search orchestration; upstream Packvium is unchanged."""
from dataclasses import replace
from time import monotonic
import logging

logger = logging.getLogger(__name__)

from packvium import (Packer, PackingConfig, IndependentSolutionValidator,
                      EffortBudget, PackingStatus, ResultFact)


def aligned_variants(items):
    """Generate subsets of original allowed rotations, never relax user rules."""
    common = None
    for item in items:
        d = item.dimensions
        edges = {d.length.ticks, d.width.ticks, d.height.ticks}
        common = edges if common is None else common & edges
    seen = set()
    for edge in sorted(common or (), reverse=True):
        for axis in range(3):
            changed = []
            for item in items:
                rotations = tuple(rot for rot in item.allowed_rotations
                    if (lambda d: (d.length.ticks, d.width.ticks, d.height.ticks)[axis])(
                        item.dimensions.rotated(rot)) == edge)
                if not rotations:
                    break
                changed.append(replace(item, allowed_rotations=rotations))
            if len(changed) != len(items):
                continue
            signature = tuple(tuple(rot.value for rot in item.allowed_rotations) for item in changed)
            if signature in seen:
                continue
            seen.add(signature)
            yield f"edge={edge};axis={axis}", tuple(changed)


def enhanced_pack(request, config):
    started = monotonic()
    end = started + config.time_limit_ms / 1000
    validator = IndependentSolutionValidator()
    originals = {i.id: i for i in request.instances}
    accepted = []
    attempts = []
    used = 0

    def run(label, items, options):
        nonlocal used
        result = Packer(options).pack(items, request.containers)
        used += result.algorithm.candidates_evaluated
        attempts.append({"strategy": label, "packed": result.packed_item_count,
                         "termination": result.termination.code})
        for candidate in (result, *result.alternatives):
            # Restore authoritative user item objects before validating and returning.
            containers = tuple(replace(c, placements=tuple(
                replace(p, instance=originals[p.instance.id]) for p in c.placements))
                for c in candidate.containers)
            unpacked = tuple(replace(u, instance=originals[u.instance.id]) for u in candidate.unpacked)
            ids = [p.instance.id for c in containers for p in c.placements] + [u.instance.id for u in unpacked]
            if len(ids) != len(originals) or set(ids) != set(originals):
                continue
            report = validator.validate(request, containers, config.minimum_support_ratio, config.clearance)
            if candidate.status.value != "invalid_result" and report.valid:
                accepted.append((label, replace(candidate, containers=containers, unpacked=unpacked,
                    alternatives=(), optimality=ResultFact("not_proven"),
                    status=PackingStatus.FEASIBLE if not unpacked else PackingStatus.BEST_FOUND)))

    variants = list(aligned_variants(request.items))
    baseline_ms = min(1500, max(1, config.time_limit_ms // 4)) if variants else config.time_limit_ms
    run("general", request.items, replace(config, time_limit_ms=baseline_ms))
    for index, (label, items) in enumerate(variants):
        if any(not result.unpacked for _, result in accepted):
            break
        remaining_ms = int((end - monotonic()) * 1000)
        budget = config.effort_budget
        remaining_effort = None if budget is None or budget.max_candidates_evaluated is None else budget.max_candidates_evaluated - used
        if remaining_ms < 20 or (remaining_effort is not None and remaining_effort <= 0):
            break
        options = PackingConfig.quality(
            time_limit_ms=max(1, remaining_ms // (len(variants) - index)), top_k=1,
            minimum_support_ratio=config.minimum_support_ratio, clearance=config.clearance,
            effort_budget=None if remaining_effort is None else EffortBudget(max_candidates_evaluated=remaining_effort),
            seed=config.seed, require_placement_coordinates=True,
        )
        try:
            run(label, items, options)
        except Exception as error:
            # An optional refinement must not discard the validated general result.
            logger.warning("Alignment search failed type=%s", type(error).__name__)
            attempts.append({"strategy": label, "packed": 0, "termination": "error"})
    if not accepted:
        raise ValueError("No validated packing result from enhanced search")
    accepted.sort(key=lambda entry: entry[1].score)
    label, best = accepted[0]
    elapsed = round((monotonic() - started) * 1000)
    message = "增强搜索：" + "；".join(
        ("通用" if a["strategy"] == "general" else "共同边长对齐") + ("未完成，保留其他有效方案" if a["termination"] == "error" else f"装入 {a['packed']} 件") for a in attempts)
    return replace(best,
        alternatives=tuple(result for _, result in accepted[1:config.top_k]),
        warnings=(*best.warnings, message),
        algorithm=replace(best.algorithm, duration_ms=elapsed),
        termination=ResultFact("complete" if monotonic() < end else "time_limit",
            {"search_mode": "enhanced", "selected_strategy": label, "attempts": attempts}),
    )
