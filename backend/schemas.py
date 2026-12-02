"""Versioned HTTP models. Physical values cross the wire as exact decimal text."""

from decimal import Decimal
from math import prod
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, BeforeValidator, ConfigDict, Field, model_validator

LENGTH_TICKS = 16_000
WEIGHT_TICKS = 8_000_000
MAX_LENGTH_MM = 1_000_000
MAX_ORDER_WEIGHT_G = 1_000_000_000
MAX_ITEMS = 300
MAX_CONTAINERS = 40
MAX_VOLUME_TICKS3 = 10 ** 30
DECIMAL = r"(0|[1-9][0-9]*)(\.[0-9]+)?"


def tick_count(value: str, scale: int) -> int:
    return int(Decimal(value) * scale)


def check_ticks(value: str, scale: int, lower: int, upper: int) -> str:
    decimal = Decimal(value)
    if not lower <= decimal <= upper:
        raise ValueError(f"value must be between {lower} and {upper}")
    scaled = decimal * scale
    if scaled != scaled.to_integral_value():
        raise ValueError(f"value must be representable in increments of 1/{scale}")
    return value


def positive_length(value: str) -> str:
    check_ticks(value, LENGTH_TICKS, 0, MAX_LENGTH_MM)
    if Decimal(value) <= 0:
        raise ValueError("dimensions must be positive")
    return value


def clearance_value(value: str) -> str:
    return check_ticks(value, LENGTH_TICKS, 0, MAX_LENGTH_MM)


def position_value(value: str) -> str:
    return check_ticks(value, LENGTH_TICKS, -MAX_LENGTH_MM, MAX_LENGTH_MM * 2)


def weight_value(value: str) -> str:
    return check_ticks(value, WEIGHT_TICKS, 0, MAX_ORDER_WEIGHT_G)


def ratio_value(value: str) -> str:
    return check_ticks(value, 1_000_000, 0, 1)


def box_volume(values: list[str]) -> int:
    return prod(tick_count(value, LENGTH_TICKS) for value in values)


def box_dimensions(values: list[str]) -> list[str]:
    if box_volume(values) > MAX_VOLUME_TICKS3:
        raise ValueError("each box must enclose at most 10^30 cubic length ticks")
    return values


def version_integer(value: Any) -> Any:
    if type(value) is not int:
        raise ValueError("schema_version must be an integer")
    return value


Identifier = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[^#\s\x00-\x1f\x7f]+$")]
InstanceId = Annotated[str, Field(min_length=3, max_length=70, pattern=r"^[^#\s\x00-\x1f\x7f]+#[1-9][0-9]*$")]
ExactDecimal = Annotated[str, Field(max_length=24, pattern=rf"^{DECIMAL}$")]
LengthValue = Annotated[ExactDecimal, AfterValidator(positive_length)]
ClearanceValue = Annotated[ExactDecimal, AfterValidator(clearance_value)]
WeightValue = Annotated[ExactDecimal, AfterValidator(weight_value)]
Ratio = Annotated[ExactDecimal, AfterValidator(ratio_value)]
PositionValue = Annotated[str, Field(max_length=25, pattern=rf"^-?{DECIMAL}$"), AfterValidator(position_value)]
LengthVector = Annotated[list[LengthValue], Field(min_length=3, max_length=3), AfterValidator(box_dimensions)]
PositionVector = Annotated[list[PositionValue], Field(min_length=3, max_length=3)]
RotationCode = Literal["LWH", "LHW", "WLH", "WHL", "HLW", "HWL"]
JobState = Literal["queued", "running", "completed", "cancelled", "timed_out", "failed"]
Version1 = Annotated[Literal[1], BeforeValidator(version_integer)]


class StrictModel(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)


class Units(StrictModel):
    length: Literal["mm"] = "mm"
    weight: Literal["g"] = "g"


class ContainerInput(StrictModel):
    id: Identifier
    dimensions: LengthVector
    quantity: Annotated[int, Field(ge=1, le=MAX_CONTAINERS)] = 1
    max_payload_g: WeightValue | None = None


class ItemInput(StrictModel):
    id: Identifier
    dimensions: LengthVector
    quantity: Annotated[int, Field(ge=1, le=MAX_ITEMS)] = 1
    weight_g: WeightValue
    shape_type: Literal["rigid_cuboid"] = "rigid_cuboid"
    keep_upright: bool = False
    allowed_rotations: Annotated[list[RotationCode], Field(min_length=1, max_length=6)] | None = None
    must_be_on_floor: bool = False
    stackable: bool = True
    max_top_load_g: WeightValue | None = None
    minimum_support_ratio: Ratio | None = None

    @model_validator(mode="after")
    def rotation_rules(self) -> "ItemInput":
        if self.allowed_rotations is None:
            return self
        if len(set(self.allowed_rotations)) != len(self.allowed_rotations):
            raise ValueError("allowed_rotations contains a duplicate")
        if self.keep_upright and not {"LWH", "WLH"}.intersection(self.allowed_rotations):
            raise ValueError("keep_upright requires an allowed LWH or WLH rotation")
        return self


class Configuration(StrictModel):
    search_mode: Literal["balanced", "enhanced"] = "balanced"
    minimum_support_ratio: Ratio = "0.75"
    clearance_mm: ClearanceValue = "0"
    solver_profile: Literal["fast", "balanced", "quality"] = "balanced"
    time_limit_ms: Annotated[int, Field(ge=1, le=10_000)] = 1_500
    effort_limit: Annotated[int, Field(ge=1, le=250_000)] = 50_000
    alternatives: Annotated[int, Field(ge=1, le=3)] = 3


class PackInput(StrictModel):
    schema_version: Version1
    units: Units = Field(default_factory=Units)
    containers: Annotated[list[ContainerInput], Field(min_length=1, max_length=12)]
    items: Annotated[list[ItemInput], Field(min_length=1, max_length=50)]
    configuration: Configuration = Field(default_factory=Configuration)

    @model_validator(mode="after")
    def total_bounds(self) -> "PackInput":
        if len({item.id for item in self.items}) != len(self.items):
            raise ValueError("product IDs must be unique")
        if len({container.id for container in self.containers}) != len(self.containers):
            raise ValueError("container type IDs must be unique")
        if sum(item.quantity for item in self.items) > MAX_ITEMS:
            raise ValueError(f"total item count must not exceed {MAX_ITEMS}")
        if sum(container.quantity for container in self.containers) > MAX_CONTAINERS:
            raise ValueError(f"total container inventory must not exceed {MAX_CONTAINERS}")
        if sum(Decimal(item.weight_g) * item.quantity for item in self.items) > MAX_ORDER_WEIGHT_G:
            raise ValueError(f"total requested weight must not exceed {MAX_ORDER_WEIGHT_G} g")
        if sum(box_volume(item.dimensions) * item.quantity for item in self.items) > MAX_VOLUME_TICKS3:
            raise ValueError("total item volume must not exceed 10^30 cubic length ticks")
        if sum(box_volume(item.dimensions) * item.quantity for item in self.containers) > MAX_VOLUME_TICKS3:
            raise ValueError("total container volume must not exceed 10^30 cubic length ticks")
        return self


class PlacementEdit(StrictModel):
    id: InstanceId
    position: PositionVector
    orientation: RotationCode


class ContainerEdit(StrictModel):
    id: InstanceId
    container_id: Identifier
    placements: Annotated[list[PlacementEdit], Field(max_length=MAX_ITEMS)]


class LayoutEdit(StrictModel):
    containers: Annotated[list[ContainerEdit], Field(max_length=MAX_CONTAINERS)]

    @model_validator(mode="after")
    def placement_bounds(self) -> "LayoutEdit":
        if sum(len(container.placements) for container in self.containers) > MAX_ITEMS:
            raise ValueError(f"total placement count must not exceed {MAX_ITEMS}")
        return self


class ValidateInput(StrictModel):
    schema_version: Version1
    request: PackInput
    layout: LayoutEdit


class Stats(BaseModel):
    packed_count: int
    unpacked_count: int
    packed_volume_mm3: str
    capacity_volume_mm3: str
    weight_g: str
    utilization_ratio: str


class PlacementOutput(BaseModel):
    id: str
    product_id: str
    container_id: str
    position: list[str]
    dimensions: list[str]
    original_dimensions: list[str]
    orientation: RotationCode
    weight_g: str
    support_ratio: str | None
    top_load_g: str | None


class ContainerOutput(BaseModel):
    id: str
    container_id: str
    dimensions: list[str]
    max_payload_g: str | None
    placements: list[PlacementOutput]
    stats: Stats


class UnpackedOutput(BaseModel):
    id: str
    product_id: str
    reason: str
    detail: list[str]
    proof: dict[str, Any]


class Replay(BaseModel):
    source: Literal["position_order"]
    placement_ids: list[str]


class Solution(BaseModel):
    rank: int
    status: str
    feasibility: dict[str, Any]
    termination: dict[str, Any]
    optimality: dict[str, Any]
    warnings: list[str]
    containers: list[ContainerOutput]
    unpacked: list[UnpackedOutput]
    stats: Stats
    replay: Replay


class PackOutput(BaseModel):
    schema_version: Literal[1] = 1
    units: Units = Field(default_factory=Units)
    status: str
    feasibility: dict[str, Any]
    warnings: list[str]
    termination: dict[str, Any]
    optimality: dict[str, Any]
    elapsed_ms: int
    solutions: list[Solution]


class JobError(BaseModel):
    code: str
    message: str
    reason: str | None = None
    field: str | None = None


class JobOutput(BaseModel):
    schema_version: Literal[1] = 1
    job_id: str
    state: JobState
    result: PackOutput | None = None
    error: JobError | None = None


class LayoutIssue(BaseModel):
    code: str
    detail: str
    container_id: str | None
    placement_ids: list[str]


class ValidateOutput(BaseModel):
    schema_version: Literal[1] = 1
    valid: bool
    issues: list[LayoutIssue]
    containers: list[ContainerOutput]
    stats: Stats
    warnings: list[str]
