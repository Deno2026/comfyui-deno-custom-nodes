from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
WEB_JS = REPO_ROOT / "web" / "js"
HARNESS_PATH = REPO_ROOT / "tests" / "js" / "late_node_types_harness.mjs"
EXTENSION_NAME = re.compile(r"registerExtension\(\{\s*name:\s*(?:\"([^\"]+)\"|([A-Z_][A-Z0-9_]*))", re.S)


def test_late_node_types_frontend_harness() -> None:
    node = shutil.which("node")
    if not node:
        pytest.skip("node executable is required for the frontend harness")

    result = subprocess.run(
        [node, str(HARNESS_PATH)],
        cwd=REPO_ROOT,
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, f"node harness failed:\n{result.stdout}\n{result.stderr}"
    assert "late_node_types_harness passed" in result.stdout


def _registered_extension_names(source: str) -> list[str]:
    names = []
    for literal, constant in EXTENSION_NAME.findall(source):
        if literal:
            names.append(literal)
            continue
        match = re.search(rf"const {constant}\s*=\s*\"([^\"]+)\"", source)
        assert match, f"extension name constant {constant} is not a string literal"
        names.append(match.group(1))
    return names


def test_node_def_extensions_are_reachable_by_late_registration() -> None:
    # Late-registered node classes only receive the beforeRegisterNodeDef setup
    # of extensions whose names start with "Deno.".
    checked = 0
    for path in sorted(WEB_JS.glob("*.js")):
        source = path.read_text(encoding="utf-8")
        if "beforeRegisterNodeDef" not in source or path.name == "deno_late_node_types.js":
            continue
        names = _registered_extension_names(source)
        assert names, f"{path.name} defines beforeRegisterNodeDef without a readable extension name"
        for name in names:
            assert name.startswith("Deno."), f"{path.name} registers {name}, which late registration skips"
            checked += 1
    assert checked >= 18
