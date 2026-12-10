"""Compatibility wrapper for the Memoir MCP server.

Memoir 0.2.9 ships a broken ``memoir_checkout`` MCP tool. The server passes a
``create`` keyword that the branch service does not accept, then reads result
attributes (``branch``, ``commit``, ``created``) that the result does not
expose, so every checkout call fails and agents cannot create a branch through
MCP.

This wrapper replaces the module-level ``checkout`` helper the tool calls and
then starts the unmodified server. It is meant to be executed as a script, not
imported by the server.

############################################################################
# WHY THIS FILE EXISTS - READ BEFORE DELETING OR "CLEANING UP" THE WRAPPER #
############################################################################
#
# Two independent defects in the same seven-line function, both confirmed on
# Memoir 0.2.9 (vendor/memoir is pinned to tag v0.2.9):
#
#   1. src/memoir/mcp/server.py calls
#          BranchService.checkout(target, create=create)
#      but the method is declared as
#          checkout(target, create_branch=None, create_if_missing=False)
#      so EVERY call, even ``create: false``, dies with
#          TypeError: BranchService.checkout() got an unexpected keyword
#          argument 'create'
#
#   2. The same function reads ``result.branch``, ``result.commit`` and
#      ``result.created``. CheckoutResult exposes only ``success``, ``target``,
#      ``current_branch``, ``message`` and ``error``, so fixing the keyword
#      above only moves the crash to
#          AttributeError: 'CheckoutResult' object has no attribute 'branch'
#
# User-visible effect: no agent can create a snapshot branch through MCP. The
# host integration is unaffected because branch synchronization and capture use
# the CLI (``memoir --json checkout -b``), which is correct.
#
# The real fix belongs upstream. Keep this wrapper only until the pinned
# submodule and the installed package both carry it; then delete this file and
# the wrapper launch in src/mcp.ts, which falls back to plain ``memoir-mcp`` on
# its own.
#
# Do not "simplify" this into a check for the buggy version: the wrapper is
# also the reason the MCP server process runs in the same uv-managed
# environment as Memoir (``uvx --from <spec> python <wrapper>``), so it imports
# the exact package the CLI uses instead of the ambient ``python3``.
#
# The wrapper is launched unconditionally by src/mcp.ts, but ``apply()`` is
# signature-gated (``has_compat_target``): on a Memoir build where upstream has
# fixed both defects it does nothing and the server runs unmodified. That keeps
# the unpinned (latest) launch safe against future upstream releases.
"""

from __future__ import annotations

import typing

import memoir.mcp.server as server


def checkout(store_path: str, target: str, create: bool = False) -> dict[str, typing.Any]:
    """Check out ``target``, creating the branch when ``create`` is true.

    Returns the same JSON-compatible document the other MCP tools return. The
    ``branch`` key keeps the name the tool contract advertises; it is the
    branch the store is on after the operation.
    """
    result = server._branch_service(store_path).checkout(
        target, create_if_missing=create
    )
    payload: dict[str, typing.Any] = result.to_dict()
    payload["branch"] = payload.get("current_branch", "")
    return payload


def apply() -> None:
    """Install the corrected checkout helper on the Memoir server module.

    The ``memoir_checkout`` tool is a closure created inside
    ``build_server``; it resolves ``checkout`` as a module global at call time,
    so rebinding the attribute before ``server.main()`` builds the server is
    enough and no upstream file has to be edited.

    The patch is signature-gated: it is installed only when the running Memoir
    still carries the upstream defects (non-zero/unknown signatures or missing
    result fields). On a fixed upstream build this function is a no-op and the
    server runs unmodified, which makes it safe to keep the wrapper launch for
    unpinned/future versions until the wrapper can be deleted outright.
    """
    if getattr(server.checkout, "_memoir_compat", False):
        return
    if not has_compat_target():
        return
    checkout._memoir_compat = True  # type: ignore[attr-defined]
    server.checkout = checkout


def has_compat_target() -> bool:
    """Whether the running Memoir still exhibits the ``checkout`` defects.

    Both defects must be present for the workaround to be needed:

    * the server module-level ``checkout`` still passes the unsupported
      ``create`` keyword to ``BranchService.checkout`` — detectable because the
      service method does not accept ``create`` (bug 1), and
    * ``CheckoutResult`` still lacks the ``branch``/``commit``/``created``
      attributes the server reads (bug 2).

    The check inspects signatures and dataclass fields only; it never calls
    into a store, so it is safe to run before the server starts.
    """
    import inspect

    try:
        from memoir.services.branch_service import BranchService
        from memoir.services.models import CheckoutResult
    except Exception:  # noqa: BLE001 - import failure must not break the server
        return False

    params = set(inspect.signature(BranchService.checkout).parameters)
    forwards_unsupported_create = "create" not in params
    fields = set(getattr(CheckoutResult, "__annotations__", {}))
    result_is_broken = not {"branch", "commit", "created"} <= fields
    return forwards_unsupported_create and result_is_broken


if __name__ == "__main__":
    # Patch first: server.main() assembles the tools that call the global.
    apply()
    server.main()
