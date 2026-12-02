"""Translate between the versioned web contract and Packvium cuboid models."""

from decimal import Decimal, localcontext
from typing import Any

from packvium import (
    Container,
    Dimensions,
    EffortBudget,
    IndependentSolutionValidator,
    Item,
    Length,
    PackedContainer,
    Packer,
    PackingConfig,
    PackingRequest,
    PackingResult,
    Placement,
    Point,
    Rotation,
    SolverProfile,
    Weight,
)
from packvium.constraints import LoadSupportGraph, load_units, top_loads

from .enhanced import enhanced_pack

from .schemas import (
    LENGTH_TICKS,
    WEIGHT_TICKS,
    ContainerOutput,
    LayoutIssue,
    PackInput,
    PackOutput,
    PlacementOutput,
    Solution,
    Stats,
    ValidateInput,
    ValidateOutput,
    tick_count,
)

CLEARANCE_WARNING = (
    "clearance_envelope_support: Packvium measures support on enlarged envelopes. "
    "Positive clearance can leave physical gaps below stacked items and above the floor."
)
ZERO_SUPPORT_WARNING = (
    "zero_minimum_support: A zero support ratio allows unsupported placements "
    "unless an individual item requires support."
)


class SolverResultError(RuntimeError):
    """The upstream solver could not produce a validated, fully accounted layout."""


def decimal_text(ticks: int, scale: int) -> str:
    with localcontext() as context:
        context.prec = 56
        value = format(Decimal(ticks) / scale, "f")
    return value.rstrip("0").rstrip(".") if "." in value else value


def length(value: str) -> Length:
    return Length(tick_count(value, LENGTH_TICKS))


def weight(value: str) -> Weight:
    return Weight(tick_count(value, WEIGHT_TICKS))


def dimensions(values: list[str]) -> Dimensions:
    return Dimensions(*(length(value) for value in values))


def dimension_values(size: Dimensions) -> list[str]:
    return [decimal_text(axis.ticks, LENGTH_TICKS) for axis in (size.length, size.width, size.height)]


def compile_request(source: PackInput) -> tuple[PackingRequest, PackingConfig]:
    containers = tuple(
        Container(
            id=entry.id,
            inner_dimensions=dimensions(entry.dimensions),
            quantity=entry.quantity,
            max_payload=weight(entry.max_payload_g) if entry.max_payload_g is not None else None,
        )
        for entry in source.containers
    )
    items = tuple(
        Item(
            id=entry.id,
            dimensions=dimensions(entry.dimensions),
            quantity=entry.quantity,
            weight=weight(entry.weight_g),
            keep_upright=entry.keep_upright,
            allowed_rotations=tuple(map(Rotation, entry.allowed_rotations)) if entry.allowed_rotations else Rotation.all(),
            stackable=entry.stackable,
            must_be_on_floor=entry.must_be_on_floor,
            max_top_load=weight(entry.max_top_load_g) if entry.max_top_load_g is not None else None,
            minimum_support_ratio=float(entry.minimum_support_ratio or "0"),
        )
        for entry in source.items
    )
    options = source.configuration
    config = PackingConfig(
        profile=SolverProfile(options.solver_profile),
        time_limit_ms=options.time_limit_ms,
        top_k=options.alternatives,
        multi_start_orders=1 if options.solver_profile == "fast" else 8,
        clearance=length(options.clearance_mm),
        minimum_support_ratio=float(options.minimum_support_ratio),
        effort_budget=EffortBudget(max_candidates_evaluated=options.effort_limit),
        require_placement_coordinates=True,
        parallel_starts=1,
    )
    return PackingRequest(items, containers), config


def layout_warnings(config: PackingConfig) -> list[str]:
    warnings = []
    if config.clearance.ticks:
        warnings.append(CLEARANCE_WARNING)
    if config.minimum_support_ratio == 0:
        warnings.append(ZERO_SUPPORT_WARNING)
    return warnings


def calculate_stats(packed: int, unpacked: int, volume: int, capacity: int, total_weight: int) -> Stats:
    return Stats(
        packed_count=packed,
        unpacked_count=unpacked,
        packed_volume_mm3=decimal_text(volume, LENGTH_TICKS ** 3),
        capacity_volume_mm3=decimal_text(capacity, LENGTH_TICKS ** 3),
        weight_g=decimal_text(total_weight, WEIGHT_TICKS),
        utilization_ratio=f"{Decimal(volume) / capacity:.8f}" if capacity else "0",
    )


def placement_output(
    placement: Placement, container_id: str, ratio: str | None, load: int | None,
) -> PlacementOutput:
    point = placement.position
    return PlacementOutput(
        id=placement.instance.id,
        product_id=placement.instance.item.id,
        container_id=container_id,
        position=[decimal_text(axis, LENGTH_TICKS) for axis in (point.x, point.y, point.z)],
        dimensions=dimension_values(placement.dimensions),
        original_dimensions=dimension_values(placement.instance.dimensions),
        orientation=placement.rotation.value,
        weight_g=decimal_text(placement.instance.weight.ticks, WEIGHT_TICKS),
        support_ratio=ratio,
        top_load_g=decimal_text(load, WEIGHT_TICKS) if load is not None else None,
    )


def container_output(packed: PackedContainer, *, report_derived: bool) -> ContainerOutput:
    capacity = packed.container.inner_dimensions.volume
    payload_limit = packed.container.max_payload
    if report_derived:
        units = load_units(packed.placements)
        graph = LoadSupportGraph(units)
        loads = top_loads(units, graph)
        ratios = [
            "1" if placement.envelope_origin.z == 0 else (
                f"{Decimal(sum(edge.area for edge in graph.supporters(index))) / placement.envelope_dimensions.base_area:.6f}"
            )
            for index, placement in enumerate(packed.placements)
        ]
        placements = [placement_output(p, packed.id, ratio, load) for p, ratio, load in zip(packed.placements, ratios, loads)]
    else:
        placements = [placement_output(p, packed.id, None, None) for p in packed.placements]
    return ContainerOutput(
        id=packed.id,
        container_id=packed.container.id,
        dimensions=dimension_values(packed.container.inner_dimensions),
        max_payload_g=decimal_text(payload_limit.ticks, WEIGHT_TICKS) if payload_limit is not None else None,
        placements=placements,
        stats=calculate_stats(packed.placement_count, 0, packed.used_volume, capacity, packed.payload_weight.ticks),
    )


def overall_stats(containers: tuple[PackedContainer, ...], unpacked: int) -> Stats:
    return calculate_stats(
        sum(packed.placement_count for packed in containers),
        unpacked,
        sum(packed.used_volume for packed in containers),
        sum(packed.container.inner_dimensions.volume for packed in containers),
        sum(packed.payload_weight.ticks for packed in containers),
    )


def facts(result: PackingResult) -> dict[str, Any]:
    return {
        "status": result.status.value,
        "feasibility": result.feasibility.to_dict(),
        "termination": result.termination.to_dict(),
        "optimality": result.optimality.to_dict(),
    }


def solution(result: PackingResult, rank: int, warnings: list[str]) -> Solution:
    replay = [
        placement.instance.id
        for packed in result.containers
        for placement in sorted(packed.placements, key=lambda p: (p.position.z, p.position.y, p.position.x, p.instance.id))
    ]
    return Solution(
        **facts(result),
        rank=rank,
        warnings=[*result.warnings, *warnings],
        containers=[container_output(packed, report_derived=True) for packed in result.containers],
        unpacked=[
            {
                "id": entry.instance.id,
                "product_id": entry.instance.item.id,
                "reason": entry.reason,
                "detail": list(entry.details),
                "proof": entry.proof.to_dict(),
            }
            for entry in result.unpacked
        ],
        stats=overall_stats(result.containers, len(result.unpacked)),
        replay={"source": "position_order", "placement_ids": replay},
    )


def layout_signature(result: PackingResult) -> tuple:
    """Hide repeated geometry when the solver only permuted equivalent instance IDs."""
    return tuple(sorted(
        (packed.container.id, tuple(sorted(
            (p.instance.item.id, p.position, p.rotation.value) for p in packed.placements
        )))
        for packed in result.containers
    ))


def solve(source: PackInput) -> PackOutput:
    request, config = compile_request(source)
    result = (enhanced_pack(request, config) if source.configuration.search_mode == "enhanced"
              else Packer(config).pack(request.items, request.containers))
    if result.status.value == "invalid_result":
        raise SolverResultError("Packvium rejected its proposed layout.")
    expected = {instance.id for instance in request.instances}
    distinct = []
    layouts = set()
    for candidate in (result, *result.alternatives):
        placed_ids = [p.instance.id for packed in candidate.containers for p in packed.placements]
        all_ids = [*placed_ids, *(entry.instance.id for entry in candidate.unpacked)]
        if len(all_ids) != len(expected) or set(all_ids) != expected:
            raise SolverResultError("Packvium returned incomplete instance accounting.")
        signature = layout_signature(candidate)
        if signature not in layouts:
            layouts.add(signature)
            distinct.append(candidate)
    warnings = layout_warnings(config)
    return PackOutput(
        **facts(result),
        warnings=[*result.warnings, *warnings],
        elapsed_ms=result.algorithm.duration_ms,
        solutions=[solution(item, rank, warnings) for rank, item in enumerate(distinct, 1)],
    )


def issue(code: str, detail: str, container: str | None, *placements: str) -> LayoutIssue:
    return LayoutIssue(code=code, detail=detail, container_id=container, placement_ids=list(placements))


def native_issues(request: PackingRequest, config: PackingConfig, packed: PackedContainer) -> list[LayoutIssue]:
    report = IndependentSolutionValidator().validate(
        request, (packed,), config.minimum_support_ratio, config.clearance,
    )
    if report.valid:
        return []
    index = {p.instance.id: p for p in packed.placements}
    found = []
    for entry in report.issues:
        detail = entry.detail
        if entry.code == "collision":
            involved = detail.split(" with ")
        elif entry.code == "payload_exceeded":
            involved = [item_id for item_id, placement in index.items() if placement.instance.weight.ticks > 0]
        elif entry.code == "top_load_exceeded":
            involved = [detail.removeprefix(f"{packed.id}: ")]
        elif entry.code == "non_stackable":
            # Native detail names the affected instance and the lower product type.
            # Find concrete supporting instances of that product in the same layout.
            affected, _, product = detail.partition(": ")
            involved = [affected]
            placement = index.get(affected)
            if placement is not None:
                involved.extend(
                    other.instance.id for other in packed.placements
                    if other.instance.id != affected and other.instance.item.id == product
                    and other.envelope_box.z2 == placement.envelope_origin.z
                    and other.envelope_box.overlap_area_xy(placement.envelope_box) > 0
                )
        else:
            involved = [detail.split(": ", 1)[0]]
        found.append(issue(entry.code, detail.strip(), packed.id, *(item for item in involved if item in index)))
    return found


def validate_layout(source: ValidateInput) -> ValidateOutput:
    request, config = compile_request(source.request)
    instances = {entry.id: entry for entry in request.instances}
    declared = {item.id: item for item in request.containers}
    issues: list[LayoutIssue] = []
    containers = []
    total_volume = 0
    total_capacity = 0
    total_weight = 0
    seen_placements: set[str] = set()
    seen_containers: set[str] = set()
    for entry in source.layout.containers:
        container = declared.get(entry.container_id)
        type_id, _, ordinal = entry.id.rpartition("#")
        if container is None or type_id != entry.container_id:
            issues.append(issue("unknown_container", entry.id, entry.id))
            continue
        sequence = int(ordinal)
        if sequence > container.quantity:
            issues.append(issue("container_inventory_exceeded", entry.id, entry.id))
            continue
        if entry.id in seen_containers:
            issues.append(issue("duplicate_container", entry.id, entry.id))
            continue
        seen_containers.add(entry.id)
        start_issue_count = len(issues)
        placements = []
        wall_crossings = []
        crossing_volume = 0
        crossing_weight = 0
        for edit in entry.placements:
            instance = instances.get(edit.id)
            if instance is None:
                issues.append(issue("unknown_item", edit.id, entry.id, edit.id))
                continue
            if edit.id in seen_placements:
                issues.append(issue("duplicate_item", edit.id, entry.id, edit.id))
                continue
            seen_placements.add(edit.id)
            location = [tick_count(axis, LENGTH_TICKS) for axis in edit.position]
            rotation = Rotation(edit.orientation)
            positioned = instance.dimensions.rotated(rotation)
            if min(location) < config.clearance.ticks:
                # Packvium Point refuses negative coordinates, so a negative envelope
                # origin fails here before constructing the native placement.
                issues.append(issue("outside_container", f"{edit.id} crosses the container origin or clearance margin", entry.id, edit.id))
                crossing_volume += positioned.volume
                crossing_weight += instance.weight.ticks
                wall_crossings.append(PlacementOutput(
                    id=instance.id,
                    product_id=instance.item.id,
                    container_id=entry.id,
                    position=[decimal_text(axis, LENGTH_TICKS) for axis in location],
                    dimensions=dimension_values(positioned),
                    original_dimensions=dimension_values(instance.dimensions),
                    orientation=rotation.value,
                    weight_g=decimal_text(instance.weight.ticks, WEIGHT_TICKS),
                    support_ratio=None,
                    top_load_g=None,
                ))
                if rotation not in instance.item.allowed_rotations:
                    issues.append(issue("forbidden_rotation", edit.id, entry.id, edit.id))
                continue
            placements.append(Placement(
                instance=instance,
                position=Point(*location),
                rotation=rotation,
                dimensions=positioned,
                envelope_origin=Point(*(axis - config.clearance.ticks for axis in location)),
                envelope_dimensions=positioned.expand(config.clearance),
            ))
        packed = PackedContainer(container, sequence, tuple(placements))
        issues.extend(native_issues(request, config, packed))
        edited = container_output(packed, report_derived=len(issues) == start_issue_count)
        volume = packed.used_volume + crossing_volume
        capacity = container.inner_dimensions.volume
        payload = packed.payload_weight.ticks + crossing_weight
        edited.placements.extend(wall_crossings)
        edited.stats = calculate_stats(len(edited.placements), 0, volume, capacity, payload)
        if wall_crossings and container.max_payload is not None and packed.payload_weight <= container.max_payload < Weight(payload):
            loaded = [placement.id for placement in edited.placements if placement.weight_g != "0"]
            issues.append(issue("payload_exceeded", entry.id, entry.id, *loaded))
        containers.append(edited)
        total_volume += volume
        total_capacity += capacity
        total_weight += payload
    return ValidateOutput(
        valid=not issues,
        issues=issues,
        containers=containers,
        stats=calculate_stats(len(seen_placements), len(instances) - len(seen_placements), total_volume, total_capacity, total_weight),
        warnings=layout_warnings(config),
    )
