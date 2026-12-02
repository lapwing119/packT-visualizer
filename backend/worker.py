"""One isolated Packvium solve. This module runs only as a subprocess."""

import json
import sys

from packvium import InvalidRequestError

from .adapter import SolverResultError, solve
from .schemas import JobError, PackInput


def main() -> None:
    request = PackInput.model_validate_json(sys.stdin.buffer.read())
    try:
        outcome = {"result": solve(request).model_dump(mode="json")}
    except InvalidRequestError as error:
        outcome = {"error": JobError(
            code=error.code, reason=error.reason, field=error.field,
            message="Packvium 拒绝了请求中的字段。",
        ).model_dump(mode="json")}
    except SolverResultError as error:
        outcome = {"error": JobError(code="invalid_solver_result", message=str(error)).model_dump(mode="json")}
    sys.stdout.write(json.dumps(outcome, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
