"""
Guards for where the SSH deploy key lives in terraform.

With use_ssh_deploy_key = true the stack creates exactly one placeholder for
the key, chosen by deploy_key_store:
  - "secretsmanager" (the default, so a plan against an existing stack shows no
    change) keeps the Secrets Manager secret;
  - "ssm" creates a standard-tier SecureString parameter
    /<secrets_prefix>/github-deploy-key instead, never the secret;
  - the parameter's value is a fixed placeholder written once through the
    write-only value_wo, so neither it nor the real key is kept in terraform
    state, and it is prevent_destroy like every secret here;
  - the instance role may call ssm:GetParameter on that one parameter only;
  - user_data hands the choice to bootstrap.sh as STACK_DEPLOY_KEY_STORE.

Run: python3 -m pytest tests/test_deploy_key_tf.py -v
"""
from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
TF = REPO / "terraform"


def _block(text: str, header: str) -> str:
    """The body of the first block whose header line matches `header`."""
    m = re.search(header, text, re.MULTILINE)
    assert m, f"block not found: {header}"
    depth = 0
    for i in range(m.end() - 1, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                return text[m.end():i]
    raise AssertionError(f"unterminated block: {header}")


def _secrets() -> str:
    return (TF / "secrets.tf").read_text()


def test_store_variable_defaults_to_secrets_manager_and_allows_only_two_values() -> None:
    body = _block((TF / "variables.tf").read_text(), r'^variable\s+"deploy_key_store"\s*\{')
    assert re.search(r'^\s*type\s*=\s*string\s*$', body, re.M)
    assert re.search(r'^\s*default\s*=\s*"secretsmanager"\s*$', body, re.M)
    assert re.search(
        r'condition\s*=\s*contains\(\["secretsmanager",\s*"ssm"\],\s*var\.deploy_key_store\)', body,
    )


def test_exactly_one_placeholder_per_store() -> None:
    text = _secrets()
    assert re.search(
        r'^\s*deploy_key_in_secrets_manager\s*=\s*var\.use_ssh_deploy_key\s*&&\s*'
        r'var\.deploy_key_store\s*==\s*"secretsmanager"\s*$', text, re.M,
    )
    assert re.search(
        r'^\s*deploy_key_in_ssm\s*=\s*var\.use_ssh_deploy_key\s*&&\s*var\.deploy_key_store\s*==\s*"ssm"\s*$',
        text, re.M,
    )
    secret = _block(text, r'^resource\s+"aws_secretsmanager_secret"\s+"github_deploy_key"\s*\{')
    assert re.search(r"^\s*count\s*=\s*local\.deploy_key_in_secrets_manager\s*\?\s*1\s*:\s*0\s*$", secret, re.M)
    param = _block(text, r'^resource\s+"aws_ssm_parameter"\s+"github_deploy_key"\s*\{')
    assert re.search(r"^\s*count\s*=\s*local\.deploy_key_in_ssm\s*\?\s*1\s*:\s*0\s*$", param, re.M)
    assert len(re.findall(r'resource\s+"aws_ssm_parameter"', text)) == 1


def test_parameter_is_a_free_securestring_placeholder() -> None:
    param = _block(_secrets(), r'^resource\s+"aws_ssm_parameter"\s+"github_deploy_key"\s*\{')
    assert re.search(r'^\s*type\s*=\s*"SecureString"\s*$', param, re.M)
    assert re.search(r'^\s*tier\s*=\s*"Standard"\s*$', param, re.M)
    assert re.search(r'^\s*value_wo\s*=\s*"placeholder"\s*$', param, re.M), "the key is never written by terraform"
    assert re.search(r"^\s*value_wo_version\s*=\s*1\s*$", param, re.M)
    assert not re.search(r"^\s*(value|insecure_value)\s*=", param, re.M), "a stored value would land in state"
    assert "key_id" not in param, "the AWS-managed aws/ssm key needs no KMS grant"
    assert re.search(r"^\s*name\s*=\s*local\.deploy_key_parameter_name\s*$", param, re.M)
    assert re.search(
        r'^\s*deploy_key_parameter_name\s*=\s*"/\$\{var\.secrets_prefix\}/github-deploy-key"\s*$',
        (TF / "names.tf").read_text(), re.M,
    )
    lifecycle = _block(param, r"^\s*lifecycle\s*\{")
    assert re.search(r"prevent_destroy\s*=\s*true", lifecycle)


def test_write_only_value_needs_terraform_1_11() -> None:
    m = re.search(r'required_version\s*=\s*">=\s*(\d+)\.(\d+)"', (TF / "main.tf").read_text())
    assert m and (int(m.group(1)), int(m.group(2))) >= (1, 11), "value_wo needs Terraform 1.11 or later"


def test_instance_role_reads_only_that_parameter() -> None:
    iam = (TF / "iam.tf").read_text()
    m = re.search(r'sid\s*=\s*"DeployKeyParameterRead"', iam)
    assert m, "missing DeployKeyParameterRead statement"
    start = iam.rfind("dynamic", 0, m.start())
    body = _block(iam[start:], r'dynamic\s+"statement"\s*\{')
    assert re.search(r"for_each\s*=\s*local\.deploy_key_in_ssm\s*\?\s*\[1\]\s*:\s*\[\]", body)
    assert re.search(r'^\s*actions\s*=\s*\["ssm:GetParameter"\]\s*$', body, re.M)
    assert re.search(
        r'^\s*resources\s*=\s*\["arn:aws:ssm:\$\{var\.aws_region\}:\$\{data\.aws_caller_identity\.current\.account_id\}'
        r':parameter\$\{local\.deploy_key_parameter_name\}"\]\s*$', body, re.M,
    ), "exactly the one parameter ARN, no wildcard"
    assert "*" not in re.search(r"resources\s*=\s*(\[.*\])", body).group(1)
    assert "ssm:*" not in iam and "ssm:GetParameters" not in iam and "kms:" not in iam


def test_user_data_hands_the_store_to_bootstrap() -> None:
    tmpl = (TF / "user_data.sh.tftpl").read_text()
    assert "STACK_DEPLOY_KEY_STORE=${deploy_key_store}" in tmpl
    assert re.search(r"^\s*deploy_key_store\s*=\s*var\.deploy_key_store\s*$", (TF / "compute.tf").read_text(), re.M)


def test_outputs_survive_either_store() -> None:
    out = _block((TF / "outputs.tf").read_text(), r'^output\s+"secret_arns"\s*\{')
    assert "one(aws_secretsmanager_secret.github_deploy_key[*].arn)" in out
    assert "one(aws_ssm_parameter.github_deploy_key[*].arn)" in out
    assert "github_deploy_key[0]" not in out, "a [0] index fails when the other store is chosen"
