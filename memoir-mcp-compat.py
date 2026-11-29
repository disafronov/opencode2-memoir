"""Compatibility wrapper for the Memoir MCP server.

Memoir 0.2.9 ships a broken ``memoir_checkout`` MCP tool. The server passes a
``create`` keyword that the branch service does not accept, then reads result
attributes (``branch``, ``commit``, ``created``) that the result does not
expose, so every checkout call fails and agents cannot create a branch through
MCP.

This wrapper replaces the module-level ``checkout`` helper the tool calls and
then starts the unmodified server. It is meant to be executed as a script, not
imported by the server.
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
    """Install the corrected checkout helper on the Memoir server module."""
    if getattr(server.checkout, "_memoir_compat", False):
        return
    checkout._memoir_compat = True  # type: ignore[attr-defined]
    server.checkout = checkout


if __name__ == "__main__":
    apply()
    server.main()
