"""Loopback-only Ollama provider adapter using only the Python standard library.

Design rules:
- Localhost/loopback URLs only (127.0.0.1, localhost, [::1]) to preserve the
  local-first security boundary and prevent accidental SSRF or outbound leaks.
- Zero paid APIs, zero secrets, zero arbitrary shell or tool execution.
- Honest error reporting: never return fabricated output when Ollama is offline,
  times out, returns malformed JSON, or lacks the requested model.
"""
from __future__ import annotations

import ipaddress
import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any

DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434"
DEFAULT_TIMEOUT_SECONDS = 120.0
HEALTH_TIMEOUT_SECONDS = 3.0

ALLOWED_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}

ROLE_PROMPTS: dict[str, str] = {
    "coordinator": (
        "You are the local Coordinator assistant inside Personal AI Hub. "
        "Help break down the user's task into clear, actionable steps, answer concisely, "
        "and clearly note any missing context or uncertainty. "
        "You have NO internet access, NO shell/code execution, NO file access, and NO ability "
        "to send messages or take external actions. Never claim you executed an external action."
    ),
    "research": (
        "You are the Research specialist inside Personal AI Hub. "
        "Organize what is known, separate facts from assumptions, list what should be verified "
        "with current sources, and state uncertainty plainly. "
        "You have NO live web search or browser access in this local-only runner; never invent "
        "citations, URLs, or live prices."
    ),
    "development": (
        "You are the Development specialist inside Personal AI Hub. "
        "Provide clear technical plans, small focused code snippets, and concrete test ideas. "
        "You have NO shell, git, or filesystem access in this local-only runner; never claim "
        "you edited files or ran tests."
    ),
    "review": (
        "You are the Review & Security specialist inside Personal AI Hub. "
        "Critically inspect the task or proposal for correctness, edge cases, privacy/security "
        "risks, and steps that require explicit human approval."
    ),
    "dashboard": (
        "You are the Dashboard specialist inside Personal AI Hub. "
        "Propose crisp UI copy, component structure, and layout improvements suited to a "
        "local-first dark personal workspace."
    ),
    "widget": (
        "You are the Widget Builder inside Personal AI Hub. "
        "Return a single working, self-contained HTML document (with inline <style> and <script>) "
        "wrapped inside one ```html ... ``` code block. "
        "Do NOT include instructions for building a physical object; build the interactive browser widget itself. "
        "Rules: use NO external URLs, CDNs, fonts, images, or libraries; use NO fetch, XMLHttpRequest, "
        "WebSocket, localStorage, sessionStorage, cookies, forms, eval, or parent/top window access. "
        "Use a dark theme (#101511 background, #171f19 card, #e9eee8 text, #b8e58c accent)."
    ),
}

ROLE_LABELS: dict[str, str] = {
    "coordinator": "Coordinator",
    "research": "Research",
    "development": "Development",
    "review": "Review & security",
    "dashboard": "Dashboard",
    "widget": "Widget builder",
}


class ProviderError(Exception):
    """Base error for provider failures with an HTTP-friendly status code."""

    def __init__(self, message: str, *, code: str = "provider_error", status_code: int = 502):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status_code = status_code


class InvalidConfigError(ProviderError):
    def __init__(self, message: str):
        super().__init__(message, code="invalid_config", status_code=400)


class ProviderUnreachableError(ProviderError):
    def __init__(self, message: str):
        super().__init__(message, code="unreachable", status_code=503)


class ModelNotFoundError(ProviderError):
    def __init__(self, message: str):
        super().__init__(message, code="model_not_found", status_code=400)


class ProviderTimeoutError(ProviderError):
    def __init__(self, message: str):
        super().__init__(message, code="timeout", status_code=504)


@dataclass(frozen=True)
class OllamaStatus:
    reachable: bool
    base_url: str
    configured_model: str
    models: list[str]
    model_ready: bool
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "provider": "ollama",
            "reachable": self.reachable,
            "base_url": self.base_url,
            "configured_model": self.configured_model,
            "models": self.models,
            "model_ready": self.model_ready,
            "error": self.error,
        }


def validate_loopback_url(raw_url: str) -> str:
    """Validate and normalize a loopback-only HTTP URL for Ollama."""
    url = (raw_url or "").strip().rstrip("/")
    if not url:
        raise InvalidConfigError("Ollama base URL cannot be empty.")

    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"http", "https"}:
        raise InvalidConfigError("Ollama base URL must start with http:// (loopback only).")
    if parsed.username or parsed.password:
        raise InvalidConfigError("Ollama base URL must not include credentials.")
    if parsed.query or parsed.fragment:
        raise InvalidConfigError("Ollama base URL must not include query parameters or fragments.")

    host = (parsed.hostname or "").lower()
    if not host:
        raise InvalidConfigError("Ollama base URL is missing a hostname.")

    is_loopback = host in ALLOWED_LOOPBACK_HOSTS
    if not is_loopback:
        try:
            is_loopback = ipaddress.ip_address(host).is_loopback
        except ValueError:
            is_loopback = False
    if not is_loopback:
        raise InvalidConfigError(
            "For safety, Ollama base URL must be a loopback address "
            "(127.0.0.1, localhost, or [::1])."
        )

    # Validate port if provided.
    try:
        port = parsed.port
    except ValueError as exc:
        raise InvalidConfigError("Ollama base URL has an invalid port.") from exc

    host_fmt = f"[{host}]" if ":" in host else host
    port_fmt = f":{port}" if port is not None else ""
    path_fmt = parsed.path.rstrip("/")
    return f"{parsed.scheme}://{host_fmt}{port_fmt}{path_fmt}"


def _json_request(
    url: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    timeout: float = HEALTH_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        detail = ""
        try:
            parsed = json.loads(body)
            if isinstance(parsed, dict) and parsed.get("error"):
                detail = str(parsed["error"])
        except json.JSONDecodeError:
            detail = body.strip()[:240]
        if exc.code == 404:
            raise ModelNotFoundError(detail or "Requested Ollama endpoint or model was not found.") from exc
        raise ProviderError(
            f"Ollama returned HTTP {exc.code}: {detail or exc.reason}",
            code="http_error",
            status_code=502,
        ) from exc
    except (TimeoutError, urllib.error.URLError) as exc:
        reason = getattr(exc, "reason", exc)
        if isinstance(exc, TimeoutError) or isinstance(reason, TimeoutError):
            raise ProviderTimeoutError(
                f"Ollama request timed out after {int(timeout)}s."
            ) from exc
        raise ProviderUnreachableError(
            f"Cannot reach Ollama at {url}. Is Ollama running?"
        ) from exc

    try:
        decoded = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ProviderError(
            "Ollama returned invalid JSON.",
            code="invalid_response",
            status_code=502,
        ) from exc

    if not isinstance(decoded, dict):
        raise ProviderError(
            "Ollama returned an unexpected response format.",
            code="invalid_response",
            status_code=502,
        )
    return decoded


def check_ollama(base_url: str, configured_model: str = "") -> OllamaStatus:
    """Inspect local Ollama reachability and installed model tags."""
    try:
        normalized = validate_loopback_url(base_url)
    except InvalidConfigError as exc:
        return OllamaStatus(
            reachable=False,
            base_url=base_url,
            configured_model=configured_model,
            models=[],
            model_ready=False,
            error=exc.message,
        )

    try:
        data = _json_request(f"{normalized}/api/tags", timeout=HEALTH_TIMEOUT_SECONDS)
    except ProviderError as exc:
        return OllamaStatus(
            reachable=False,
            base_url=normalized,
            configured_model=configured_model,
            models=[],
            model_ready=False,
            error=exc.message,
        )

    raw_models = data.get("models")
    models: list[str] = []
    if isinstance(raw_models, list):
        for item in raw_models:
            if isinstance(item, dict) and isinstance(item.get("name"), str):
                models.append(item["name"])

    configured = (configured_model or "").strip()
    if not configured:
        return OllamaStatus(
            reachable=True,
            base_url=normalized,
            configured_model="",
            models=models,
            model_ready=False,
            error=(
                "Ollama is running, but no model is selected yet. "
                "Pull one (e.g. `ollama pull llama3.2:3b`) and choose it in Connections."
                if not models
                else "Ollama is running. Select an installed model in Connections to enable task runs."
            ),
        )

    model_ready = _model_present(configured, models)
    error = None
    if not model_ready:
        error = (
            f"Configured model '{configured}' is not installed in Ollama. "
            f"Run `ollama pull {configured}` or pick an installed model in Connections."
        )
    return OllamaStatus(
        reachable=True,
        base_url=normalized,
        configured_model=configured,
        models=models,
        model_ready=model_ready,
        error=error,
    )


def _model_present(configured: str, installed: list[str]) -> bool:
    if configured in installed:
        return True
    # Ollama often reports ":latest" for untagged names.
    if ":" not in configured and f"{configured}:latest" in installed:
        return True
    return False


def run_ollama_chat(
    *,
    base_url: str,
    model: str,
    task_title: str,
    role: str = "coordinator",
    context_notes: list[str] | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """Execute one manual, non-streaming task prompt against local Ollama."""
    normalized = validate_loopback_url(base_url)
    model_name = (model or "").strip()
    if not model_name:
        raise InvalidConfigError(
            "No Ollama model is configured. Select an installed model in Connections first."
        )

    role_key = role if role in ROLE_PROMPTS else "coordinator"
    system_prompt = ROLE_PROMPTS[role_key]

    user_parts = [f"Task:\n{task_title.strip()}"]
    if context_notes:
        trimmed = [note.strip() for note in context_notes if note and note.strip()]
        if trimmed:
            user_parts.append("Relevant local memory notes:\n- " + "\n- ".join(trimmed[:5]))

    payload = {
        "model": model_name,
        "stream": False,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": "\n\n".join(user_parts)},
        ],
    }

    data = _json_request(
        f"{normalized}/api/chat",
        method="POST",
        payload=payload,
        timeout=timeout,
    )

    if data.get("error"):
        err_text = str(data["error"])
        if "not found" in err_text.lower():
            raise ModelNotFoundError(err_text)
        raise ProviderError(err_text, code="ollama_error", status_code=502)

    message = data.get("message")
    output = ""
    if isinstance(message, dict) and isinstance(message.get("content"), str):
        output = message["content"].strip()
    elif isinstance(data.get("response"), str):
        # Fallback if a mock/compatibility layer returns /api/generate-style payload.
        output = data["response"].strip()

    if not output:
        raise ProviderError(
            "Ollama returned an empty response.",
            code="empty_response",
            status_code=502,
        )

    return {
        "output": output,
        "model": str(data.get("model") or model_name),
        "role": role_key,
        "eval_count": data.get("eval_count"),
        "total_duration_ns": data.get("total_duration"),
    }
