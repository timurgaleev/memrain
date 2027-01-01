"""
Assertions on scripts/bootstrap.sh content.
These tests verify the bootstrap script has the expected structure and commands
without executing it — safe to run on any machine.
"""

import shutil
import stat
import subprocess
from pathlib import Path

import pytest

BOOTSTRAP = Path(__file__).parent.parent / "scripts" / "bootstrap.sh"


def read_bootstrap() -> str:
    return BOOTSTRAP.read_text(encoding="utf-8")


def test_bootstrap_exists():
    assert BOOTSTRAP.exists(), "scripts/bootstrap.sh must exist"


def test_bootstrap_is_executable():
    mode = BOOTSTRAP.stat().st_mode
    assert bool(mode & stat.S_IXUSR), "scripts/bootstrap.sh must be user-executable"


def test_bootstrap_shebang():
    content = read_bootstrap()
    assert content.startswith("#!/bin/bash"), "Must start with #!/bin/bash shebang"


def test_bootstrap_strict_mode():
    content = read_bootstrap()
    assert "set -euo pipefail" in content, "Must set -euo pipefail for strict error handling"


def test_bootstrap_installs_packages():
    content = read_bootstrap()
    assert "dnf install -y" in content, "Must use dnf install -y"
    for pkg in ("docker", "git", "amazon-efs-utils", "jq", "aws-cli", "unzip"):
        assert pkg in content, f"Must install {pkg} via dnf"


def test_bootstrap_enables_docker():
    content = read_bootstrap()
    assert "systemctl enable --now docker" in content, "Must enable and start docker service"


def test_bootstrap_efs_mount_retry_loop():
    content = read_bootstrap()
    assert "mountpoint -q" in content, "Must check EFS mount with mountpoint -q"
    # Retry loop: 5 iterations (either `for i` or `for _`).
    assert ("for i in 1 2 3 4 5" in content) or ("for _ in 1 2 3 4 5" in content), (
        "Must have a 5-iteration retry loop for EFS mount"
    )
    assert "sleep 10" in content, "Must sleep between EFS mount retries"


def test_bootstrap_efs_mount_failure_check():
    content = read_bootstrap()
    assert "EFS mount failed" in content, "Must exit with error message if EFS mount fails"


def test_bootstrap_git_clone_or_pull():
    content = read_bootstrap()
    assert "git clone" in content, "Must git clone the repo on first boot"
    assert "git -C" in content and "pull --ff-only" in content, (
        "Must git pull if repo already cloned (idempotent)"
    )


def test_bootstrap_fetches_deploy_key_from_secrets_manager():
    """Private repo: EC2 fetches the SSH deploy key from Secrets Manager."""
    content = read_bootstrap()
    assert "/github-deploy-key" in content, (
        "Must reference the github-deploy-key secret (under the configured prefix)"
    )
    assert "STACK_SECRETS_PREFIX" in content, (
        "Secret name must be parameterized by STACK_SECRETS_PREFIX, not hardcoded"
    )
    assert "aws secretsmanager get-secret-value" in content, (
        "Must fetch the deploy key via AWS CLI"
    )


def test_bootstrap_uses_ssh_for_git():
    """The fetched deploy key must be used via GIT_SSH_COMMAND for git operations."""
    content = read_bootstrap()
    assert "GIT_SSH_COMMAND" in content, (
        "Must set GIT_SSH_COMMAND so git clone uses our deploy key"
    )
    assert "IdentitiesOnly=yes" in content, (
        "Must set IdentitiesOnly=yes so the EC2 only offers our key"
    )


def test_bootstrap_deploy_key_file_perms():
    """Deploy key file must be created with mode 0600."""
    content = read_bootstrap()
    # SSH dir created with 700 + key file created with 600
    assert "chmod 700" in content, "Must chmod 700 the SSH dir"
    assert "chmod 600" in content, "Must chmod 600 the deploy key file"


def test_bootstrap_fetch_secrets():
    content = read_bootstrap()
    assert "fetch-secrets.sh" in content, "Must invoke fetch-secrets.sh to populate /run/secrets"


def test_bootstrap_docker_compose_up():
    content = read_bootstrap()
    assert "docker compose " in content and "up -d --build" in content, (
        "Must run docker compose ... up -d --build to start the stack"
    )


def test_bootstrap_aws_profile_config():
    content = read_bootstrap()
    assert "/home/ec2-user/.aws/config" in content, (
        "Must bake ~/.aws/config for IMDS-based credentials"
    )
    assert "credential_source = Ec2InstanceMetadata" in content, (
        "Must set credential_source = Ec2InstanceMetadata for IAM instance role"
    )
    # 0644 (not 0600) — the file carries no secrets and the memrain
    # container reads it as a non-root uid for IMDS-based Bedrock creds.
    assert "chmod 0644 /home/ec2-user/.aws/config" in content, (
        "AWS config must be 0644 so the non-root memrain container can read it"
    )


def test_bootstrap_idempotency_guards():
    content = read_bootstrap()
    # EFS already mounted check
    assert "mountpoint -q" in content, "Must check if EFS already mounted before remounting"
    # Repo already cloned check
    assert "[ -d" in content and ".git" in content, (
        "Must check if repo already cloned before cloning"
    )


# ---------------------------------------------------------------------------
# New-install names and the legacy guards (behaviour, run in a sandbox).
# ---------------------------------------------------------------------------
REPO_ROOT = BOOTSTRAP.parent.parent
STUB_LIB = REPO_ROOT / "tests" / "lib" / "secrets-stub.sh"
DEPLOY_SH = REPO_ROOT / "deploy" / "deploy.sh"
COMPOSE_PATH = REPO_ROOT / "deploy" / "docker-compose.yml"
RULE = "# " + "-" * 75 + "\n"


def _section(start: str, end: str) -> str:
    """The bootstrap text from the section header `start` up to `end`."""
    content = read_bootstrap()
    i = content.index(RULE + start)
    j = content.index(RULE + end, i)
    return content[i:j]


def _write_aws_stub(bin_dir: Path) -> None:
    subprocess.run(
        ["bash", "-c", f'. "{STUB_LIB}"; write_aws_stub "$1"', "_", str(bin_dir)],
        check=True,
    )


def _stub_file(stub: Path, kind: str, secret_id: str, value: str) -> None:
    d = stub / kind
    d.mkdir(parents=True, exist_ok=True)
    (d / secret_id.replace("/", "__")).write_text(value)


def test_subdomain_falls_back_to_the_legacy_key_then_brain():
    content = read_bootstrap()
    line = ': "${STACK_SUBDOMAIN:=${STACK_MEMEX_SUBDOMAIN:-brain}}"'
    assert line in content
    # The legacy key is read in that fallback only.
    assert content.count("STACK_MEMEX_SUBDOMAIN") == 1

    def resolve(env: dict) -> str:
        out = subprocess.run(
            ["bash", "-c", f'set -u; {line}; printf %s "$STACK_SUBDOMAIN"'],
            env={"PATH": "/usr/bin:/bin", **env}, capture_output=True, text=True, check=True,
        )
        return out.stdout

    assert resolve({}) == "brain"
    assert resolve({"STACK_MEMEX_SUBDOMAIN": "legacy"}) == "legacy"
    assert resolve({"STACK_SUBDOMAIN": "new", "STACK_MEMEX_SUBDOMAIN": "legacy"}) == "new"


def test_new_install_defaults_and_seeded_dirs():
    content = read_bootstrap()
    assert ': "${STACK_PROJECT:=memrain}"' in content
    seed = _section("# 4. Seed canonical EFS dirs", "# 4b. Code-index seed")
    assert "for d in vault memrain workspace workspace/memory skills credentials; do" in seed
    assert "mkdir -p /var/log/memrain" in content
    assert 'mkdir -p "$EFS_REPO"' in content


def test_guards_run_before_seeding_and_before_compose():
    content = read_bootstrap()
    guards = content.index("legacy_guard_data_dir")
    assert guards < content.index("# 4. Seed canonical EFS dirs")
    assert guards < content.index("docker compose --env-file .env")
    for fn in ("legacy_guard_container", "legacy_guard_mount", "legacy_guard_data_dir", "legacy_guard_repo"):
        assert fn in content


def test_compose_up_never_removes_orphans():
    commands = [ln for ln in read_bootstrap().splitlines() if not ln.lstrip().startswith("#")]
    assert not [ln for ln in commands if "--remove-orphans" in ln]
    assert any("docker compose" in ln and "up -d --build" in ln for ln in commands)


def _clone_script(opt: Path, ssh_dir: Path | None = None) -> str:
    text = _section("# 3. Clone or update the repo.", "# 4. Seed canonical EFS dirs")
    old = 'REPO_DIR="/opt/${STACK_PROJECT}"'
    assert text.count(old) == 1
    text = text.replace(old, f'REPO_DIR="{opt}/${{STACK_PROJECT}}"')
    if ssh_dir is not None:
        assert text.count('SSH_DIR="/root/.ssh"') == 1
        text = text.replace('SSH_DIR="/root/.ssh"', f'SSH_DIR="{ssh_dir}"')
    return "set -euo pipefail\n" + text


def _source_repo(tmp_path: Path) -> Path:
    src = tmp_path / "src-repo"
    (src / "deploy" / "lib").mkdir(parents=True)
    (src / "deploy" / "lib" / "legacy-guard.sh").write_text(
        (REPO_ROOT / "deploy" / "lib" / "legacy-guard.sh").read_text()
    )
    git = ["git", "-C", str(src), "-c", "user.email=t@example.com", "-c", "user.name=t"]
    subprocess.run(["git", "init", "-q", str(src)], check=True)
    subprocess.run(git + ["add", "-A"], check=True)
    subprocess.run(git + ["commit", "-q", "-m", "init"], check=True)
    return src


def _run_clone(tmp_path: Path, docker_names: str = "", extra: dict[str, str] | None = None,
               ssh_dir: Path | None = None) -> tuple[subprocess.CompletedProcess, Path, Path]:
    opt = tmp_path / "opt"
    opt.mkdir(exist_ok=True)
    efs = tmp_path / "efs" / "memrain"
    efs.mkdir(parents=True, exist_ok=True)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(exist_ok=True)
    docker = bin_dir / "docker"
    docker.write_text(f"#!/bin/sh\nprintf '%s' '{docker_names}'\n")
    docker.chmod(0o755)
    src = tmp_path / "src-repo"
    if not src.exists():
        _source_repo(tmp_path)
    env = {
        "PATH": f"{bin_dir}:/usr/bin:/bin:/usr/sbin:/sbin",
        "HOME": str(tmp_path),
        "STACK_REPO_URL": str(src),
        "STACK_PROJECT": "memrain",
        "STACK_USE_SSH_DEPLOY_KEY": "false",
        "STACK_SECRETS_PREFIX": "memrain",
        "STACK_AWS_REGION": "eu-west-1",
        "EFS_DATA": str(efs),
        **(extra or {}),
    }
    out = subprocess.run(["bash", "-c", _clone_script(opt, ssh_dir)], env=env, capture_output=True, text=True, timeout=60)
    return out, opt, efs


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_clean_host_gets_the_checkout_in_place(tmp_path):
    out, opt, _ = _run_clone(tmp_path)
    assert out.returncode == 0, out.stderr
    assert (opt / "memrain" / ".git").is_dir()
    assert (opt / "memrain" / "deploy" / "lib" / "legacy-guard.sh").is_file()
    assert [p.name for p in opt.iterdir()] == ["memrain"], "the staging dir must be gone"


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_legacy_data_dir_refuses_and_leaves_no_checkout(tmp_path):
    efs = tmp_path / "efs" / "memrain"
    (efs / "memex").mkdir(parents=True)
    (efs / "memex" / "config.json").write_text("{}")
    out, opt, _ = _run_clone(tmp_path)
    assert out.returncode != 0
    assert "FATAL" in out.stdout and "mv " in out.stderr
    assert list(opt.iterdir()) == [], "a refused run must leave no checkout or staging dir"
    assert not (efs / "memrain").exists()


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_running_legacy_container_refuses(tmp_path):
    out, opt, _ = _run_clone(tmp_path, docker_names="deploy-memex-1")
    assert out.returncode != 0
    assert "deploy-memex-1" in out.stderr
    assert list(opt.iterdir()) == []


def _git(repo: Path, *args: str) -> str:
    base = ["git", "-C", str(repo), "-c", "user.email=t@example.com", "-c", "user.name=t"]
    return subprocess.run(base + list(args), check=True, capture_output=True, text=True).stdout.strip()


def _existing_checkout_behind_upstream(tmp_path: Path) -> tuple[Path, str, str]:
    """/opt/memrain cloned from the source repo, then the source moves ahead."""
    src = _source_repo(tmp_path)
    checkout = tmp_path / "opt" / "memrain"
    checkout.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "clone", "-q", str(src), str(checkout)], check=True)
    before = _git(checkout, "rev-parse", "HEAD")
    (src / "NEW").write_text("renamed release\n")
    _git(src, "add", "-A")
    _git(src, "commit", "-q", "-m", "ahead")
    return checkout, before, _git(src, "rev-parse", "HEAD")


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_refused_run_leaves_an_existing_checkout_unchanged(tmp_path):
    checkout, before, _ = _existing_checkout_behind_upstream(tmp_path)
    out, _, _ = _run_clone(tmp_path, docker_names="deploy-memex-1")
    assert out.returncode != 0
    assert "deploy-memex-1" in out.stderr
    assert _git(checkout, "rev-parse", "HEAD") == before, "the running stack's checkout must not move"
    assert not (checkout / "NEW").exists()


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_existing_checkout_fast_forwards_after_the_guards_pass(tmp_path):
    checkout, _, ahead = _existing_checkout_behind_upstream(tmp_path)
    out, _, _ = _run_clone(tmp_path)
    assert out.returncode == 0, out.stderr
    assert _git(checkout, "rev-parse", "HEAD") == ahead
    assert (checkout / "NEW").is_file()


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_empty_repo_dir_gets_the_checkout(tmp_path):
    (tmp_path / "opt" / "memrain").mkdir(parents=True)
    out, opt, _ = _run_clone(tmp_path)
    assert out.returncode == 0, out.stderr
    assert (opt / "memrain" / ".git").is_dir()
    assert [p.name for p in opt.iterdir()] == ["memrain"]


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_non_empty_non_git_repo_dir_is_refused_before_cloning(tmp_path):
    (tmp_path / "opt" / "memrain").mkdir(parents=True)
    (tmp_path / "opt" / "memrain" / "keep.txt").write_text("x")
    out, opt, _ = _run_clone(tmp_path)
    assert out.returncode != 0
    assert "not an empty directory" in out.stdout
    assert sorted(p.name for p in opt.iterdir()) == ["memrain"]
    assert [p.name for p in (opt / "memrain").iterdir()] == ["keep.txt"]


DEPLOY_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAAtest\n-----END OPENSSH PRIVATE KEY-----\n"


def _run_ssh_clone(tmp_path: Path, store: str, value: str) -> tuple[subprocess.CompletedProcess, Path, Path, Path]:
    """Clone in SSH deploy-key mode; a stub aws answers both key stores with `value`."""
    stub = tmp_path / "keystub"
    (stub / "bin").mkdir(parents=True, exist_ok=True)
    (stub / "value").write_text(value)
    aws = stub / "bin" / "aws"
    aws.write_text(
        '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$STUB_DIR/aws.log"\n'
        'case "$1 $2" in\n'
        '  "ssm get-parameter"|"secretsmanager get-secret-value") cat "$STUB_DIR/value" ;;\n'
        '  *) exit 254 ;;\n'
        'esac\n'
    )
    aws.chmod(0o755)
    ssh_dir = tmp_path / "root-ssh"
    extra = {
        "PATH": f"{stub / 'bin'}:{tmp_path / 'bin'}:/usr/bin:/bin:/usr/sbin:/sbin",
        "STUB_DIR": str(stub),
        "STACK_USE_SSH_DEPLOY_KEY": "true",
        "STACK_DEPLOY_KEY_STORE": store,
    }
    out, opt, _ = _run_clone(tmp_path, extra=extra, ssh_dir=ssh_dir)
    log = stub / "aws.log"
    return out, opt, ssh_dir, log


def _ssh_command(key: Path) -> str:
    known = key.parent / "github_known_hosts"
    return (f"ssh -i '{key}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes"
            f" -o UserKnownHostsFile='{known}'")


GITHUB_KNOWN_HOSTS = REPO_ROOT / "deploy" / "ssh" / "github_known_hosts"
# docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints
GITHUB_FINGERPRINTS = {
    "ED25519": "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
    "ECDSA": "SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM",
    "RSA": "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s",
}


def _github_key_lines() -> list[str]:
    return [ln for ln in GITHUB_KNOWN_HOSTS.read_text().splitlines() if ln and not ln.startswith("#")]


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_ssm_deploy_key_lands_0600_and_the_checkout_uses_it(tmp_path):
    out, opt, ssh_dir, log = _run_ssh_clone(tmp_path, "ssm", DEPLOY_KEY)
    assert out.returncode == 0, out.stdout + out.stderr
    key = ssh_dir / "memrain_deploy_key"
    assert key.read_text() == DEPLOY_KEY
    assert stat.S_IMODE(key.stat().st_mode) == 0o600
    assert stat.S_IMODE(ssh_dir.stat().st_mode) == 0o700
    assert sorted(p.name for p in ssh_dir.iterdir()) == ["github_known_hosts", "memrain_deploy_key"], \
        "no temp key file may stay behind"
    known = ssh_dir / "github_known_hosts"
    assert known.read_text().splitlines() == _github_key_lines()
    assert stat.S_IMODE(known.stat().st_mode) == 0o644
    calls = log.read_text().splitlines()
    assert calls == [
        "ssm get-parameter --name /memrain/github-deploy-key --with-decryption"
        " --query Parameter.Value --output text --region eu-west-1"
    ]
    assert _git(opt / "memrain", "config", "core.sshCommand") == _ssh_command(key)
    assert "PRIVATE KEY" not in out.stdout + out.stderr


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_existing_checkout_gets_the_deploy_key_command(tmp_path):
    checkout, _, ahead = _existing_checkout_behind_upstream(tmp_path)
    out, _, ssh_dir, _ = _run_ssh_clone(tmp_path, "ssm", DEPLOY_KEY)
    assert out.returncode == 0, out.stdout + out.stderr
    assert _git(checkout, "rev-parse", "HEAD") == ahead
    assert _git(checkout, "config", "core.sshCommand") == _ssh_command(ssh_dir / "memrain_deploy_key")


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_secrets_manager_store_still_reads_the_secret(tmp_path):
    out, opt, ssh_dir, log = _run_ssh_clone(tmp_path, "secretsmanager", DEPLOY_KEY)
    assert out.returncode == 0, out.stdout + out.stderr
    assert log.read_text().startswith("secretsmanager get-secret-value --secret-id memrain/github-deploy-key ")
    assert "ssm" not in log.read_text()
    assert (ssh_dir / "memrain_deploy_key").read_text() == DEPLOY_KEY
    assert _git(opt / "memrain", "config", "core.sshCommand") == _ssh_command(ssh_dir / "memrain_deploy_key")


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_placeholder_deploy_key_is_fatal_before_cloning(tmp_path):
    out, opt, ssh_dir, _ = _run_ssh_clone(tmp_path, "ssm", "placeholder\n")
    assert out.returncode != 0
    assert "not a private key" in out.stdout
    assert list(opt.iterdir()) == [], "nothing may be cloned with an unfilled key"
    assert list(ssh_dir.iterdir()) == [], "neither the key file nor its temp file may stay"


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
def test_unknown_deploy_key_store_is_fatal_without_an_aws_call(tmp_path):
    out, opt, ssh_dir, log = _run_ssh_clone(tmp_path, "vault", DEPLOY_KEY)
    assert out.returncode != 0
    assert "STACK_DEPLOY_KEY_STORE must be secretsmanager or ssm" in out.stdout
    assert not log.exists()
    assert list(opt.iterdir()) == [] and list(ssh_dir.iterdir()) == []


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
@pytest.mark.skipif(shutil.which("ssh-keygen") is None, reason="ssh-keygen not installed")
def test_pinned_github_host_keys_match_the_published_fingerprints():
    out = subprocess.run(["ssh-keygen", "-lf", str(GITHUB_KNOWN_HOSTS)], capture_output=True, text=True, check=True)
    got = {ln.split()[-1].strip("()"): ln.split()[1] for ln in out.stdout.splitlines()}
    assert got == GITHUB_FINGERPRINTS
    assert all(ln.startswith("github.com ") for ln in _github_key_lines())


def test_bootstrap_and_the_runbook_carry_the_same_host_keys():
    keys = _github_key_lines()
    boot = read_bootstrap()
    inline = boot[boot.index("<<'KNOWN_HOSTS'\n") + len("<<'KNOWN_HOSTS'\n"):boot.index("\nKNOWN_HOSTS\n")]
    assert inline.splitlines() == keys
    doc = (REPO_ROOT / "docs" / "DEPLOYMENT.md").read_text()
    block = doc[doc.index("<<'KNOWN_HOSTS'\n") + len("<<'KNOWN_HOSTS'\n"):doc.index("\n   KNOWN_HOSTS\n")]
    assert [ln.strip() for ln in block.splitlines()] == keys
    assert "accept-new" not in boot and "accept-new" not in doc


@pytest.mark.skipif(shutil.which("git") is None or shutil.which("ssh") is None, reason="git or ssh not installed")
def test_checkout_ssh_command_trusts_only_the_pinned_keys(tmp_path):
    out, opt, ssh_dir, _ = _run_ssh_clone(tmp_path, "ssm", DEPLOY_KEY)
    assert out.returncode == 0, out.stdout + out.stderr
    command = _git(opt / "memrain", "config", "core.sshCommand")
    # git runs the command through sh; -G prints the effective options without connecting.
    cfg = subprocess.run(["sh", "-c", f"{command} -G github.com"], capture_output=True, text=True, check=True).stdout
    assert "stricthostkeychecking true" in cfg.splitlines()
    assert f"userknownhostsfile {ssh_dir / 'github_known_hosts'}" in cfg.splitlines()
    found = subprocess.run(["ssh-keygen", "-F", "github.com", "-f", str(ssh_dir / "github_known_hosts")],
                           capture_output=True, text=True)
    assert found.returncode == 0


def test_runbook_replaces_stack_env_lines_and_stops_before_git_on_a_bad_key():
    doc = (REPO_ROOT / "docs" / "DEPLOYMENT.md").read_text()
    script = doc[doc.index("bash -s <<'SWITCH'"):doc.index("   SWITCH\n")]
    assert "set -euo pipefail" in script
    assert "set_env STACK_USE_SSH_DEPLOY_KEY true" in script and "set_env STACK_DEPLOY_KEY_STORE ssm" in script
    check = script.index("if ! grep -q 'PRIVATE KEY-----'")
    assert script.index('rm -f "${KEY}.new"', check) < script.index("exit 1", check) < script.index("git -C")


def test_runbook_set_env_replaces_a_present_line_and_adds_a_missing_one(tmp_path):
    doc = (REPO_ROOT / "docs" / "DEPLOYMENT.md").read_text()
    start = doc.index("   set_env() {")
    fn = "\n".join(ln[3:] for ln in doc[start:doc.index("\n   }\n", start) + 5].splitlines())
    env = tmp_path / "stack-env"
    env.write_text("STACK_USE_SSH_DEPLOY_KEY=false\nSTACK_DEPLOY_KEY_STORE=secretsmanager\nSTACK_PROJECT=memrain\n")
    fn = fn.replace("/etc/stack-env", str(env))
    subprocess.run(["bash", "-c", fn + "\nset_env STACK_USE_SSH_DEPLOY_KEY true\nset_env STACK_DEPLOY_KEY_STORE ssm\n"
                    "set_env STACK_REPO_URL git@github.com:o/r.git\n"], check=True)
    assert env.read_text().splitlines() == [
        "STACK_USE_SSH_DEPLOY_KEY=true", "STACK_DEPLOY_KEY_STORE=ssm", "STACK_PROJECT=memrain",
        "STACK_REPO_URL=git@github.com:o/r.git",
    ]


def test_https_mode_leaves_no_ssh_command_on_the_checkout(tmp_path):
    out, opt, _ = _run_clone(tmp_path)
    assert out.returncode == 0, out.stderr
    probe = subprocess.run(["git", "-C", str(opt / "memrain"), "config", "core.sshCommand"],
                           capture_output=True, text=True)
    assert probe.returncode == 1 and probe.stdout == ""


def _env_script(repo: Path) -> str:
    text = _section("# 5. Render /opt/<project>/.env", "# 7. Bake AWS profile")
    return "set -euo pipefail\n" + text


def _run_env(tmp_path: Path, secrets: dict[str, str] | None = None, deny: dict[str, str] | None = None,
             denyget: dict[str, str] | None = None, extra: dict[str, str] | None = None,
             old_env: str | None = None):
    repo = tmp_path / "opt" / "memrain"
    (repo / "deploy" / "secrets").mkdir(parents=True)
    if old_env is not None:
        (repo / ".env").write_text(old_env)
    (repo / "deploy" / "secrets" / "lib.sh").write_text((REPO_ROOT / "deploy" / "secrets" / "lib.sh").read_text())
    (repo / "deploy" / "secrets" / "fetch-secrets.sh").write_text("exit 0\n")
    stub = tmp_path / "stub"
    _write_aws_stub(stub / "bin")
    for kind, items in (("secrets", secrets), ("deny", deny), ("denyget", denyget)):
        for sid, val in (items or {}).items():
            _stub_file(stub, kind, sid, val)
    env = {
        "PATH": f"{stub / 'bin'}:/usr/bin:/bin",
        "HOME": str(tmp_path),
        "STUB_DIR": str(stub),
        "STACK_PROJECT": "memrain",
        "STACK_SECRETS_PREFIX": "memex",
        "STACK_AWS_REGION": "eu-west-1",
        "STACK_DOMAIN": "example.com",
        "STACK_SUBDOMAIN": "brain",
        "REPO_DIR": str(repo),
        "EFS_DATA": "/mnt/memrain-efs/memrain",
        "EFS_REPO": "/mnt/memrain-efs/memrain-repo",
        **(extra or {}),
    }
    out = subprocess.run(["bash", "-c", _env_script(repo)], env=env, capture_output=True, text=True, timeout=60)
    env_file = repo / ".env"
    return out, (env_file.read_text() if env_file.exists() else None)


def test_env_uses_new_names_and_legacy_secrets_resolve(tmp_path):
    out, env = _run_env(
        tmp_path,
        secrets={"memex/memex-postgres-url": "postgres://x", "memex/memex-admin-bootstrap": "adm-token-value"},
        extra={"MEMEX_PUBLIC_WRITE": "1"},
    )
    assert out.returncode == 0, out.stderr
    lines = env.splitlines()
    for expected in (
        "SUBDOMAIN=brain",
        "PUBLIC_HOST=brain.example.com",
        "MEMRAIN_PUBLIC_URL=https://brain.example.com",
        "MEMRAIN_PUBLIC_WRITE=1",
        "MEMRAIN_REQUIRE_POSTGRES=1",
        "MEMRAIN_ADMIN_BOOTSTRAP=adm-token-value",
    ):
        assert expected in lines, (expected, env)
    # A database setting now, on by default: an .env line would no longer reach the container.
    assert "MEMRAIN_OAUTH_REQUIRE_LOGIN" not in env
    assert not [ln for ln in lines if ln.startswith("MEMEX_")]
    assert "adm-token-value" not in out.stdout + out.stderr


def test_no_postgres_secret_no_require_flag_and_no_admin(tmp_path):
    out, env = _run_env(tmp_path)
    assert out.returncode == 0, out.stderr
    assert "MEMRAIN_REQUIRE_POSTGRES" not in env
    assert "MEMRAIN_ADMIN_BOOTSTRAP" not in env
    assert "MEMRAIN_OAUTH_REQUIRE_LOGIN" not in env
    assert "WARN" in out.stdout


def test_new_secret_name_is_read_when_both_names_agree(tmp_path):
    out, env = _run_env(
        tmp_path,
        secrets={"memex/memrain-admin-bootstrap": "same-adm", "memex/memex-admin-bootstrap": "same-adm"},
    )
    assert out.returncode == 0, out.stderr
    assert "MEMRAIN_ADMIN_BOOTSTRAP=same-adm" in env.splitlines()
    assert "admin bootstrap token fetched from memex/memrain-admin-bootstrap" in out.stdout


def test_empty_new_secret_name_falls_back_to_legacy(tmp_path):
    out, env = _run_env(
        tmp_path,
        secrets={"memex/memrain-admin-bootstrap": "", "memex/memex-admin-bootstrap": "old-adm"},
    )
    assert out.returncode == 0, out.stderr
    assert "MEMRAIN_ADMIN_BOOTSTRAP=old-adm" in env.splitlines()


def test_conflicting_secret_names_are_fatal(tmp_path):
    out, env = _run_env(
        tmp_path,
        secrets={"memex/memrain-admin-bootstrap": "new-adm", "memex/memex-admin-bootstrap": "old-adm"},
    )
    assert out.returncode != 0
    assert "FATAL" in out.stdout
    assert "both hold a value" in out.stderr
    assert "new-adm" not in out.stdout + out.stderr
    assert "old-adm" not in out.stdout + out.stderr
    assert "MEMRAIN_ADMIN_BOOTSTRAP" not in (env or "")


@pytest.mark.parametrize("mode", ["deny", "denyget"])
def test_admin_secret_access_denied_is_fatal(tmp_path, mode):
    kwargs = {mode: {"memex/memrain-admin-bootstrap": "AccessDeniedException"}}
    if mode == "denyget":
        kwargs["secrets"] = {"memex/memrain-admin-bootstrap": "adm"}
    out, env = _run_env(tmp_path, **kwargs)
    assert out.returncode != 0
    assert "FATAL" in out.stdout
    assert "MEMRAIN_ADMIN_BOOTSTRAP" not in (env or "")


def test_postgres_secret_access_denied_is_fatal_before_env(tmp_path):
    out, env = _run_env(tmp_path, deny={"memex/memrain-postgres-url": "AccessDeniedException"})
    assert out.returncode != 0
    assert "FATAL" in out.stdout
    assert env is None


def test_postgres_override_sets_require_and_is_kept_in_env(tmp_path):
    out, env = _run_env(
        tmp_path,
        secrets={"ops/brain-db-url": "postgres://x"},
        extra={"POSTGRES_URL_SECRET_NAME": "ops/brain-db-url"},
    )
    assert out.returncode == 0, out.stderr
    lines = env.splitlines()
    assert "MEMRAIN_REQUIRE_POSTGRES=1" in lines
    assert "POSTGRES_URL_SECRET_NAME=ops/brain-db-url" in lines


def test_overrides_survive_the_env_rewrite_and_stack_env_wins(tmp_path):
    old = (
        "# Generated by scripts/bootstrap.sh\n"
        "POSTGRES_URL_SECRET_NAME=ops/brain-db-url   # hand-added\n"
        "PUBLIC_BEARER_SECRET_NAME=ops/old-bearer\n"
        "MEMRAIN_ADMIN_BOOTSTRAP=stale\n"
    )
    out, env = _run_env(
        tmp_path,
        secrets={"ops/brain-db-url": "postgres://x"},
        extra={"PUBLIC_BEARER_SECRET_NAME": "ops/new-bearer"},
        old_env=old,
    )
    assert out.returncode == 0, out.stderr
    lines = env.splitlines()
    assert "POSTGRES_URL_SECRET_NAME=ops/brain-db-url" in lines
    assert "PUBLIC_BEARER_SECRET_NAME=ops/new-bearer" in lines
    assert "MEMRAIN_REQUIRE_POSTGRES=1" in lines
    assert not [ln for ln in lines if ln.startswith(("INTERNAL_TOKEN_SECRET_NAME", "TUNNEL_TOKEN_SECRET_NAME"))]
    assert "MEMRAIN_ADMIN_BOOTSTRAP=stale" not in lines


def test_public_auth_oauth_survives_the_env_rewrite(tmp_path):
    # Dropped, fetch-secrets would bring the static public bearer back (or every
    # public request would 503 once its secret is gone).
    out, env = _run_env(tmp_path, old_env="MEMRAIN_PUBLIC_AUTH=oauth\n")
    assert out.returncode == 0, out.stderr
    assert "MEMRAIN_PUBLIC_AUTH=oauth" in env.splitlines()
    out, env = _run_env(tmp_path / "legacy", old_env="MEMEX_PUBLIC_AUTH=oauth\n")
    assert out.returncode == 0, out.stderr
    assert "MEMRAIN_PUBLIC_AUTH=oauth" in env.splitlines()
    out, env = _run_env(tmp_path / "none")
    assert out.returncode == 0, out.stderr
    assert "PUBLIC_AUTH" not in env


def test_invalid_override_is_fatal_before_env(tmp_path):
    out, env = _run_env(tmp_path, old_env="POSTGRES_URL_SECRET_NAME='a b'\n")
    assert out.returncode != 0
    assert "FATAL" in out.stdout
    assert env == "POSTGRES_URL_SECRET_NAME='a b'\n", "the old .env must be left as it was"


# ---------------------------------------------------------------------------
# T-dep-12: the caddy overlay heredoc against the real base compose file.
# ---------------------------------------------------------------------------
def _render_overlay(tmp_path: Path, legacy: bool = False) -> Path:
    block = _section("# 7b. Caddy ingress", "# 8. Compose up")
    start = block.index('compose.caddy.yml" <<EOF\n') + len('compose.caddy.yml" <<EOF\n')
    body = block[start:block.index("\nEOF\n", start) + 1]
    body = body.replace("${STACK_PROJECT}", "memrain").replace("${EFS_DATA}", str(tmp_path / "efs"))
    assert "${" not in body
    if legacy:
        # How a pre-rename bootstrap rendered the dependency.
        body = body.replace("\n      memrain:\n", "\n      memex:\n")
        assert "\n      memex:\n" in body
    out = tmp_path / ("compose.caddy.legacy.yml" if legacy else "compose.caddy.yml")
    out.write_text(body)
    return out


def _compose(tmp_path: Path, overlay: Path, *args: str) -> subprocess.CompletedProcess:
    env = tmp_path / "fixture.env"
    env.write_text(
        "AWS_REGION=eu-west-1\nEFS_MOUNT=/mnt/fixture-efs/stack\nEFS_REPO=/mnt/fixture-efs/repo\n"
        f"COMPOSE_FILE={COMPOSE_PATH}:{overlay}\n"
    )
    out = subprocess.run(["docker", "compose", "--env-file", str(env), *args],
                         capture_output=True, text=True, timeout=60, cwd=tmp_path)
    if out.returncode != 0 and "Cannot connect" in out.stderr:
        pytest.skip("docker daemon not reachable")
    return out


def _install_units(tmp_path: Path, project: str) -> tuple[Path, Path]:
    """Run bootstrap's unit step for a checkout of `project`; its units and log."""
    text = read_bootstrap()
    start = text.index("# The scheduled units, with this install's checkout path")
    step = text[start:text.index("mkdir -p /home/ec2-user/.aws", start)]
    bin_dir, units = tmp_path / "bin", tmp_path / "units"
    bin_dir.mkdir(exist_ok=True)
    units.mkdir(exist_ok=True)
    systemctl = bin_dir / "systemctl"
    systemctl.write_text('#!/bin/sh\necho "$@" >> "$UNIT_DIR/../systemctl.log"\n')
    systemctl.chmod(0o755)
    repo = Path(f"/opt/{project}")
    # The checkout itself is this tree; only the path written into the units differs.
    step = step.replace('"${REPO_DIR}"/deploy/systemd', f'"{REPO_ROOT}"/deploy/systemd')
    subprocess.run(
        ["bash", "-c", "set -euo pipefail\n" + step], check=True, timeout=30,
        env={"PATH": f"{bin_dir}:/usr/bin:/bin", "REPO_DIR": str(repo), "UNIT_DIR": str(units)},
    )
    return units, tmp_path / "systemctl.log"


SHIPPED_UNITS = sorted((REPO_ROOT / "deploy" / "systemd").iterdir())


def test_units_of_the_default_project_are_byte_identical(tmp_path):
    units, log = _install_units(tmp_path, "memrain")
    assert sorted(p.name for p in units.iterdir()) == [p.name for p in SHIPPED_UNITS]
    for shipped in SHIPPED_UNITS:
        assert (units / shipped.name).read_bytes() == shipped.read_bytes(), shipped.name
    assert log.read_text() == "daemon-reload\n", "the step must not enable anything"


def test_units_follow_the_checkout_path_of_another_project(tmp_path):
    units, _ = _install_units(tmp_path, "brain-two")
    text = "".join(p.read_text() for p in units.iterdir())
    assert "/opt/memrain" not in text
    assert "ExecStart=/opt/brain-two/scripts/rotate-memrain-public-bearer.sh\n" in text
    assert text.count("EnvironmentFile=-/opt/brain-two/.env\n") == 2


def test_a_unit_that_is_already_installed_is_left_alone(tmp_path):
    kept = tmp_path / "units" / "memrain-eval-probe.timer"
    kept.parent.mkdir()
    kept.write_text("edited by the operator\n")
    units, _ = _install_units(tmp_path, "memrain")
    assert kept.read_text() == "edited by the operator\n"
    assert (units / "memrain-eval-probe.service").exists()


def test_overlay_points_at_the_memrain_service():
    block = _section("# 7b. Caddy ingress", "# 8. Compose up")
    assert "reverse_proxy memrain:18790" in block
    assert "\n      memrain:\n        condition: service_started" in block
    assert "grep -Eq '^(MEMRAIN|MEMEX)_ASSUME_PUBLIC='" in block
    assert 'echo "MEMRAIN_ASSUME_PUBLIC=1"' in block


def test_caddy_compresses_the_panel_but_not_the_live_feed():
    block = _section("# 7b. Caddy ingress", "# 8. Compose up")
    encode = block[block.index("\tencode zstd gzip {"):block.index("\treverse_proxy")]
    for kind in ("text/html", "text/css", "application/javascript", "application/json"):
        assert f"header Content-Type {kind}*" in encode
    # Compressed, the first event of a stream waits in Caddy until the second one arrives.
    assert "event-stream" not in encode and "text/*" not in encode


@pytest.mark.skipif(shutil.which("docker") is None, reason="docker not installed")
def test_overlay_services_with_compose_file_list(tmp_path):
    out = _compose(tmp_path, _render_overlay(tmp_path), "config", "--services")
    assert out.returncode == 0, out.stderr
    assert set(out.stdout.split()) == {"memrain", "caddy"}, "cloudflared must stay parked"


@pytest.mark.skipif(shutil.which("docker") is None, reason="docker not installed")
def test_legacy_overlay_fails_and_deploy_preflight_matches_it(tmp_path):
    legacy = _render_overlay(tmp_path, legacy=True)
    out = _compose(tmp_path, legacy, "config", "-q")
    assert out.returncode != 0
    pattern = "'^[[:space:]]+memex:[[:space:]]*$'"
    assert pattern in DEPLOY_SH.read_text(), "deploy.sh preflight regex changed"
    grep = subprocess.run(["grep", "-Eq", pattern.strip("'"), str(legacy)])
    assert grep.returncode == 0
    current = subprocess.run(["grep", "-Eq", pattern.strip("'"), str(_render_overlay(tmp_path))])
    assert current.returncode == 1
