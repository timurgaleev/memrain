"""
Asserts terraform/iam.tf lets the instance role invoke the Bedrock models the
runtime calls, and nothing broader:

  - amazon.titan-embed-text-v2:0  embeddings, pinned to var.aws_region
  - anthropic.claude-haiku-5-5*   utility tier and the Ask chat default
  - anthropic.claude-sonnet-5-5*  facts, synthesis, think
  - anthropic.claude-opus-5-5*    the opt-in deep synthesis tier

Each model is named; no action or resource wildcard grants a model family the
code does not call. Claude stays region-locked by the BedrockDenyOffRegion
statement, and the cross-region inference profiles are enumerated in the
stack's own region and account.

Run: python3 -m pytest tests/test_memrain_iam.py -v
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
IAM = REPO / "terraform" / "iam.tf"

# The default model ids in deploy/memrain/src/core/llm/{haiku,sonnet}.ts and
# the deep tier in resolve-model.ts.
CLAUDE_MODELS = ("haiku-5-5", "sonnet-5-5", "opus-5-5")
PROFILE_PREFIX = (
    "arn:aws:bedrock:${var.aws_region}:"
    "${data.aws_caller_identity.current.account_id}:inference-profile/"
)


def _read() -> str:
    if not IAM.is_file():
        pytest.skip(f"{IAM} missing — see test_iam_file_exists")
    return IAM.read_text()


def _statement(sid: str) -> str:
    m = re.search(rf'sid\s*=\s*"{sid}".*?\n  }}\n', _read(), re.S)
    assert m, f"no {sid} statement in iam.tf"
    return m.group(0)


def _resources(stmt: str) -> list[str]:
    return re.findall(r'"(arn:aws:bedrock:[^"]+)"', stmt)


def test_iam_file_exists() -> None:
    assert IAM.is_file()


def test_titan_embed_is_region_pinned() -> None:
    arns = _resources(_statement("BedrockInvoke"))
    assert (
        "arn:aws:bedrock:${var.aws_region}::foundation-model/amazon.titan-embed-text-v2:0"
        in arns
    ), arns


@pytest.mark.parametrize("model", CLAUDE_MODELS)
def test_claude_model_is_named(model: str) -> None:
    arns = _resources(_statement("BedrockInvoke"))
    assert f"arn:aws:bedrock:*::foundation-model/anthropic.claude-{model}*" in arns, arns


@pytest.mark.parametrize("model", CLAUDE_MODELS)
def test_claude_profile_is_in_own_region_and_account(model: str) -> None:
    arns = _resources(_statement("BedrockInvoke"))
    assert f"{PROFILE_PREFIX}eu.anthropic.claude-{model}*" in arns, arns


def test_every_invoke_resource_names_a_model() -> None:
    for arn in _resources(_statement("BedrockInvoke")):
        model = arn.rsplit("/", 1)[1]
        assert re.match(r"^(eu\.|global\.)?(amazon\.(titan|nova)|anthropic\.claude-[a-z]+-\d)", model), arn


def test_profiles_never_leave_own_region_and_account() -> None:
    for arn in _resources(_statement("BedrockInvoke")):
        if ":inference-profile/" in arn:
            assert arn.startswith(PROFILE_PREFIX), arn


def test_no_bedrock_wildcards() -> None:
    text = _read()
    assert '"bedrock:*"' not in text, "enumerate the bedrock actions"
    assert not re.search(r'foundation-model/\*"', text), "no foundation-model/* grant"
    assert not re.search(r'inference-profile/\*"', text), "no inference-profile/* grant"
    assert not re.search(r'anthropic\.claude-\*"', _statement("BedrockInvoke")), \
        "Claude is granted per model, not as a family"


def test_claude_is_region_locked() -> None:
    stmt = _statement("BedrockDenyOffRegion")
    assert 'effect = "Deny"' in stmt
    assert '"arn:aws:bedrock:*::foundation-model/anthropic.claude-*"' in stmt
    assert '"aws:RequestedRegion"' in stmt
    assert "var.bedrock_allowed_regions" in stmt
