"""
Deterministic Git branch diff inspector, security vulnerability scanner,
and cross-document design consistency checker for the Visulate Review Agent.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
from typing import Any, Dict, List, Optional, Tuple


SKIP_SCAN_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".svg", ".webp", ".pdf",
    ".zip", ".tar", ".gz", ".tgz", ".jar", ".war", ".class", ".pyc",
    ".woff", ".woff2", ".ttf", ".eot", ".mp4", ".mp3", ".db", ".sqlite",
}

SKIP_SCAN_FILES = {
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "uv.lock",
    "poetry.lock", "Cargo.lock", "composer.lock",
}

UNUSED_SKIP_DIRS = {
    ".git", "node_modules", "vendor", "dist", "build", "__pycache__",
    ".venv", "venv", ".angular", ".pytest_cache", ".mypy_cache", "target",
    ".idea", ".vscode", "coverage", ".tox", ".nox", ".eggs", "htmlcov",
    "out", ".next", ".nuxt",
}

# Standard repo root, build, toolchain, or framework convention files that are not imported by code.
STANDARD_ROOT_OR_TOOL_FILES = {
    "readme", "readme.md", "license", "license.md", "license.txt", "copying",
    "changelog", "changelog.md", "contributing.md", "security.md", "codeowners",
    ".gitignore", ".gitattributes", ".dockerignore", ".editorconfig",
    ".nvmrc", ".node-version", ".python-version", ".tool-versions",
    "package.json", "pyproject.toml", "setup.py", "setup.cfg", "pipfile",
    "makefile", "gnumakefile", "justfile", "procfile", "rakefile", "gemfile",
    "angular.json", "nx.json", "turbo.json", "lerna.json",
    "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts",
    "go.mod", "go.sum", "cargo.toml", "composer.json", "cmakelists.txt",
    "jenkinsfile", ".gitlab-ci.yml", ".travis.yml", "alembic.ini",
}

STANDARD_ENTRYPOINT_BASENAMES = {
    "__init__.py", "__main__.py", "conftest.py", "manage.py", "wsgi.py", "asgi.py",
    "main.py", "app.py", "main.ts", "main.js", "app.ts", "app.js",
    "server.js", "server.ts", "index.js", "index.ts", "index.jsx", "index.tsx",
    "index.html", "main.go", "main.java", "application.java", "program.cs",
    "polyfills.ts", "test.ts", "environments.ts", "environment.ts", "environment.prod.ts",
}

GENERIC_STEMS = {
    "index", "main", "app", "init", "config", "settings", "utils", "util",
    "helpers", "helper", "common", "base", "core", "types", "models", "model",
    "views", "view", "routes", "route", "schema", "schemas", "db", "database",
    "client", "server", "service", "services", "constants", "env", "readme",
    "setup", "test", "tests", "spec", "errors", "exceptions", "logger", "logging",
}

LEFTOVER_FILENAME_RE = re.compile(
    r"(?i)(?:\.(?:bak|old|orig|tmp|swp|disabled)$|(?:^|[_\-.])(?:old|backup|bak|copy|deprecated|unused)(?:[_\-.]|$))"
)

DOC_EXTENSIONS = {".md", ".markdown", ".rst", ".adoc", ".txt"}

CODE_EXTENSIONS = {
    ".py", ".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs",
    ".java", ".go", ".rb", ".php", ".rs", ".cs", ".kt", ".scala",
}

STATIC_ASSET_DIRS = {"assets", "public", "static", "images", "img", "fonts", "icons"}
SEQUENTIAL_MIGRATION_MARKERS = ("migrations/", "alembic/versions/", "flyway/", "liquibase/", "db/migrate/")
CANONICAL_PROJECT_DOCS = {
    "program.json", "01-requirements-sow.md", "02-technical-design.md",
    "03-implementation-plan.md", "04-install-guide.md",
}

ENTRYPOINT_CONTENT_RE = re.compile(
    r"(?:if\s+__name__\s*==\s*['\"]__main__['\"]|"
    r"\bFastAPI\s*\(|\bFlask\s*\(|\bexpress\s*\(|"
    r"@SpringBootApplication|\bfunc\s+main\s*\(|"
    r"public\s+static\s+void\s+main\s*\()"
)

# (rule_id, severity, category, regex, message, recommendation)
SECURITY_AND_HYGIENE_RULES: List[Tuple[str, str, str, re.Pattern, str, str]] = [
    (
        "HARDCODED_PRIVATE_KEY",
        "critical",
        "secrets",
        re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"),
        "Private cryptographic key material detected in branch diff.",
        "Remove the key immediately, rotate it, and load secrets from a secret manager or environment variables.",
    ),
    (
        "HARDCODED_CLOUD_KEY",
        "critical",
        "secrets",
        re.compile(r"\b(?:AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{35}|ghp_[0-9A-Za-z]{36}|github_pat_[0-9A-Za-z_]{20,}|sk-[A-Za-z0-9]{20,})\b"),
        "Cloud/API key or personal access token pattern detected.",
        "Revoke/rotate the exposed token and inject credentials via environment variables or Secret Manager.",
    ),
    (
        "HARDCODED_PASSWORD",
        "high",
        "secrets",
        re.compile(
            r"(?i)(?:password|passwd|pwd|db_pass|secret_key|api_secret|client_secret)\s*[:=]\s*['\"](?!\s*['\"]|\$\{|\$[A-Z_]|<|your_|changeme|example|placeholder|xxx|\*\*\*)[^'\"]{4,}['\"]"
        ),
        "Potential hardcoded password or secret literal.",
        "Move credential values out of source/config files into environment variables or a secret store.",
    ),
    (
        "EMBEDDED_DSN_CREDENTIALS",
        "high",
        "secrets",
        re.compile(r"(?i)\b(?:postgres(?:ql)?|oracle|mysql|mongodb(?:\+srv)?|mssql)://[^/\s:@$<{]+:[^/\s@$<{]{3,}@"),
        "Database connection URL appears to embed plaintext username/password.",
        "Parameterize credentials separately via environment variables instead of embedding them in a DSN URL.",
    ),
    (
        "SQL_INJECTION_CONCAT",
        "high",
        "sql_injection",
        re.compile(
            r"(?i)(?:execute|query|oci_parse|cursor\.execute)\s*\(\s*(?:f['\"][\s\S]{0,80}\b(?:SELECT|INSERT|UPDATE|DELETE|MERGE)\b[\s\S]{0,120}\{|\s*['\"][^'\"]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^'\"]*['\"]\s*(?:\+|\.|%))"
        ),
        "Potential SQL injection via string concatenation/interpolation in a query execution call.",
        "Use parameterized bind variables (:param, $1, %s, ?) instead of building SQL strings with user/dynamic input.",
    ),
    (
        "COMMAND_INJECTION_SHELL",
        "high",
        "command_injection",
        re.compile(r"(?:\bsubprocess\.(?:run|Popen|call|check_output|check_call)\([^)]*shell\s*=\s*True|\bos\.system\s*\(|\bchild_process\.exec\s*\(|\bexecSync\s*\()"),
        "Shell command execution detected (command injection risk if any argument derives from untrusted input).",
        "Use argument-array execution (`execFile`, `subprocess.run([...], shell=False)`) with strict input allowlists.",
    ),
    (
        "UNSAFE_EVAL_DESERIALIZE",
        "high",
        "code_execution",
        re.compile(r"(?:\b(?:eval|exec)\s*\(|\bpickle\.loads?\s*\(|\byaml\.load\s*\((?![^)]*SafeLoader)|\bunserialize\s*\()"),
        "Dynamic code evaluation or unsafe deserialization detected.",
        "Replace `eval`/`exec` with structured parsers, use `yaml.safe_load`, and prefer JSON over `pickle`/`unserialize`.",
    ),
    (
        "XSS_UNSAFE_HTML",
        "medium",
        "xss",
        re.compile(r"(?:\.innerHTML\s*=|dangerouslySetInnerHTML|bypassSecurityTrust(?:Html|Script|Url|ResourceUrl)\s*\()"),
        "Direct HTML injection / framework sanitization bypass detected.",
        "Use framework auto-escaping or sanitize untrusted HTML with an allowlist sanitizer before rendering.",
    ),
    (
        "TLS_VERIFICATION_DISABLED",
        "high",
        "transport_security",
        re.compile(r"(?:verify\s*=\s*False|rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['\"]?0)"),
        "TLS certificate verification is explicitly disabled.",
        "Keep TLS verification enabled and configure trusted CA certificates properly.",
    ),
    (
        "WEAK_HASH_CRYPTO",
        "medium",
        "cryptography",
        re.compile(r"(?i)(?:hashlib\.(?:md5|sha1)\s*\(|createHash\s*\(\s*['\"](?:md5|sha1)['\"]|\bmd5\s*\(\s*\$)"),
        "Weak hash algorithm (MD5/SHA1) detected.",
        "Use Argon2/bcrypt/scrypt for password hashing and SHA-256+ for integrity/digests.",
    ),
    (
        "OVERBROAD_DB_PRIVILEGE",
        "high",
        "database_security",
        re.compile(r"(?i)\bGRANT\s+(?:ALL\s+PRIVILEGES|DBA|SUPERUSER)\b"),
        "Overly broad database privilege grant detected (`GRANT ALL` / `DBA` / `SUPERUSER`).",
        "Apply least-privilege grants scoped to specific schemas, tables, and application roles.",
    ),
    (
        "DESTRUCTIVE_SQL_UNCONDITIONAL",
        "medium",
        "database_safety",
        re.compile(r"(?i)\b(?:DROP\s+(?:TABLE|SCHEMA|DATABASE)\s+(?!IF\s+EXISTS)|TRUNCATE\s+TABLE)\b"),
        "Destructive DDL/DML statement (`DROP` without `IF EXISTS` or `TRUNCATE TABLE`) detected.",
        "Guard destructive migration statements carefully and document rollback/backup requirements.",
    ),
]


def _run_git(repo_dir: str, args: List[str], timeout: int = 20) -> Tuple[int, str, str]:
    try:
        res = subprocess.run(
            ["git", "-c", "safe.directory=*"] + args,
            cwd=repo_dir,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return res.returncode, res.stdout, res.stderr
    except Exception as err:
        return 1, "", str(err)


def detect_base_branch(repo_dir: str, current_branch: str, requested_base: Optional[str] = None) -> str:
    if requested_base:
        rc, _, _ = _run_git(repo_dir, ["rev-parse", "--verify", requested_base])
        if rc == 0:
            return requested_base

    candidates = ["main", "master", "origin/main", "origin/master"]
    for cand in candidates:
        if cand == current_branch:
            continue
        rc, _, _ = _run_git(repo_dir, ["rev-parse", "--verify", cand])
        if rc == 0:
            return cand

    # Fallback: current branch is already main/master -> compare against HEAD (working tree changes)
    rc, _, _ = _run_git(repo_dir, ["rev-parse", "--verify", "HEAD"])
    return "HEAD" if rc == 0 else ""


def classify_file(rel_path: str) -> str:
    norm = rel_path.replace("\\", "/")
    lower = norm.lower()
    base = os.path.basename(lower)
    _, ext = os.path.splitext(lower)

    if lower.startswith("docs/projects/") or lower.startswith("docs/modernization/") or ext in (".md", ".markdown", ".rst", ".adoc"):
        return "design_docs"
    if ext in (".sql", ".pks", ".pkb", ".pls", ".prc", ".fnc", ".trg"):
        return "database_sql"
    if any(tok in lower for tok in ("test", "spec.", "_test.", ".test.")):
        return "tests"
    if base.startswith("dockerfile") or ext in (".yaml", ".yml", ".json", ".toml", ".ini", ".conf", ".env") or "nginx" in base:
        return "config_iac"
    return "application_code"


def _is_scannable(rel_path: str) -> bool:
    base = os.path.basename(rel_path)
    if base in SKIP_SCAN_FILES:
        return False
    _, ext = os.path.splitext(base.lower())
    return ext not in SKIP_SCAN_EXTS


def inspect_branch_changes(
    repo_dir: str,
    base_branch: Optional[str] = None,
    max_diff_chars: int = 60000,
) -> Dict[str, Any]:
    """
    Collects complete branch context: current branch, base branch, merge-base,
    branch commits, committed file changes, staged/unstaged/untracked changes,
    category breakdown, and bounded unified diffs.
    """
    if not repo_dir or not os.path.isdir(repo_dir):
        raise ValueError(f"Repository directory not found: {repo_dir}")

    _, branch_out, _ = _run_git(repo_dir, ["rev-parse", "--abbrev-ref", "HEAD"])
    current_branch = branch_out.strip() or "HEAD"
    resolved_base = detect_base_branch(repo_dir, current_branch, base_branch)

    merge_base = ""
    commits: List[str] = []
    committed_files: List[Dict[str, str]] = []
    committed_diff = ""

    if resolved_base and resolved_base != "HEAD" and resolved_base != current_branch:
        rc_mb, mb_out, _ = _run_git(repo_dir, ["merge-base", resolved_base, "HEAD"])
        merge_base = mb_out.strip() if rc_mb == 0 else resolved_base

        rc_log, log_out, _ = _run_git(repo_dir, ["log", "--oneline", "-n", "50", f"{merge_base}..HEAD"])
        if rc_log == 0 and log_out.strip():
            commits = [line.strip() for line in log_out.strip().splitlines() if line.strip()]

        rc_ns, ns_out, _ = _run_git(repo_dir, ["diff", "--name-status", f"{merge_base}...HEAD"])
        if rc_ns == 0 and ns_out.strip():
            for line in ns_out.splitlines():
                parts = line.split("\t")
                if len(parts) >= 2:
                    status = parts[0].strip()
                    path = parts[-1].strip()
                    committed_files.append({"status": status, "path": path, "source": "branch_commit", "category": classify_file(path)})

        rc_df, df_out, _ = _run_git(repo_dir, ["diff", "--unified=3", f"{merge_base}...HEAD"])
        if rc_df == 0:
            committed_diff = df_out

    # Working tree changes (staged, unstaged, untracked — use -uall to expand untracked directories)
    working_files: List[Dict[str, str]] = []
    untracked_files: List[str] = []
    rc_st, st_out, _ = _run_git(repo_dir, ["status", "--porcelain=v1", "-uall"])
    if rc_st == 0 and st_out:
        for line in st_out.splitlines():
            if len(line) < 4:
                continue
            xy = line[:2]
            path = line[3:].strip()
            if " -> " in path:
                path = path.split(" -> ")[-1].strip()
            path = path.strip('"')
            if xy == "??":
                untracked_files.append(path)
                working_files.append({"status": "??", "path": path, "source": "untracked", "category": classify_file(path)})
            else:
                working_files.append({"status": xy.strip() or "M", "path": path, "source": "working_tree", "category": classify_file(path)})

    _, staged_diff, _ = _run_git(repo_dir, ["diff", "--cached", "--unified=3"])
    _, unstaged_diff, _ = _run_git(repo_dir, ["diff", "--unified=3"])

    # Combine unique changed files
    seen_paths = set()
    all_changed_files: List[Dict[str, str]] = []
    for item in committed_files + working_files:
        if item["path"] not in seen_paths:
            seen_paths.add(item["path"])
            all_changed_files.append(item)

    categories: Dict[str, List[str]] = {}
    for item in all_changed_files:
        categories.setdefault(item["category"], []).append(item["path"])

    # Assemble bounded diff preview (committed + staged + unstaged + untracked previews)
    diff_sections: List[str] = []
    if committed_diff.strip():
        diff_sections.append(f"### Committed Branch Diff ({resolved_base}...HEAD)\n```diff\n{committed_diff.strip()}\n```")
    if staged_diff.strip():
        diff_sections.append(f"### Staged Changes (Index)\n```diff\n{staged_diff.strip()}\n```")
    if unstaged_diff.strip():
        diff_sections.append(f"### Unstaged Working-Tree Changes\n```diff\n{unstaged_diff.strip()}\n```")

    untracked_previews: List[str] = []
    for u_rel in untracked_files[:25]:
        if not _is_scannable(u_rel):
            continue
        abs_p = _safe_existing_repo_file(repo_dir, u_rel)
        if not abs_p or os.path.getsize(abs_p) > 200 * 1024:
            continue
        try:
            with open(abs_p, "r", encoding="utf-8", errors="ignore") as fh:
                snippet = fh.read(4000)
            untracked_previews.append(f"#### Untracked File: `{u_rel}`\n```\n{snippet}\n```")
        except OSError:
            continue
    if untracked_previews:
        diff_sections.append("### Untracked Files (Preview)\n" + "\n\n".join(untracked_previews))

    combined_diff = "\n\n".join(diff_sections)
    diff_truncated = len(combined_diff) > max_diff_chars
    if diff_truncated:
        combined_diff = combined_diff[:max_diff_chars] + "\n\n... [Diff truncated — use `get_file_diff(repo, rel_path)` or `read_repo_file` for full inspection of individual files] ..."

    # Run deterministic security + design consistency scan across full raw diffs + untracked files
    scan_results = run_security_and_consistency_scan(
        repo_dir=repo_dir,
        changed_files=all_changed_files,
        raw_diffs=[committed_diff, staged_diff, unstaged_diff],
        untracked_files=untracked_files,
    )

    return {
        "currentBranch": current_branch,
        "baseBranch": resolved_base,
        "mergeBase": merge_base[:12] if merge_base else "",
        "commitCount": len(commits),
        "commits": commits,
        "changedFileCount": len(all_changed_files),
        "changedFiles": all_changed_files,
        "filesByCategory": categories,
        "diffTruncated": diff_truncated,
        "diffPreview": combined_diff,
        "deterministicFindings": scan_results,
    }


def _safe_existing_repo_file(repo_dir: str, rel_path: str) -> Optional[str]:
    """Resolves rel_path inside repo_dir, rejecting symlinks, traversal, absolute paths, and .git."""
    if not rel_path or not isinstance(rel_path, str):
        return None
    norm_rel = rel_path.replace("\\", "/")
    if norm_rel.startswith("/") or os.path.isabs(rel_path):
        return None
    parts = [p for p in norm_rel.split("/") if p]
    if not parts or ".." in parts or "." in parts or ".git" in parts:
        return None
    canonical_repo = os.path.realpath(repo_dir)
    curr = canonical_repo
    for part in parts:
        curr = os.path.join(curr, part)
        if os.path.islink(curr):
            return None
    abs_p = os.path.abspath(curr)
    if os.path.commonpath([canonical_repo, abs_p]) != canonical_repo or abs_p == canonical_repo:
        return None
    real_p = os.path.realpath(abs_p)
    if os.path.commonpath([canonical_repo, real_p]) != canonical_repo or real_p == canonical_repo:
        return None
    if ".git" in os.path.relpath(real_p, canonical_repo).split(os.sep):
        return None
    if not os.path.isfile(real_p):
        return None
    return real_p


def _scan_added_lines_in_diff(diff_text: str) -> List[Dict[str, Any]]:
    findings: List[Dict[str, Any]] = []
    current_file = ""
    current_line = 0

    for raw_line in (diff_text or "").splitlines():
        if raw_line.startswith("diff --git "):
            current_file = ""
            current_line = 0
            continue
        if raw_line.startswith("+++ /dev/null"):
            current_file = ""
            continue
        if raw_line.startswith("+++ b/"):
            current_file = raw_line[6:].strip()
            continue
        if raw_line.startswith("@@ "):
            m = re.search(r"\+(\d+)", raw_line)
            current_line = int(m.group(1)) if m else 0
            continue
        if raw_line.startswith("+") and not raw_line.startswith("+++"):
            added_text = raw_line[1:]
            if current_file and _is_scannable(current_file) and not current_file.lower().endswith(".md"):
                for rule_id, severity, category, pattern, msg, rec in SECURITY_AND_HYGIENE_RULES:
                    if pattern.search(added_text):
                        findings.append({
                            "rule": rule_id,
                            "severity": severity,
                            "category": category,
                            "file": current_file,
                            "line": current_line,
                            "message": msg,
                            "recommendation": rec,
                            "snippet": added_text.strip()[:160],
                        })
            current_line += 1
        elif raw_line.startswith(" "):
            current_line += 1

    return findings


def _scan_untracked_file(repo_dir: str, rel_path: str) -> List[Dict[str, Any]]:
    findings: List[Dict[str, Any]] = []
    if not _is_scannable(rel_path) or rel_path.lower().endswith(".md"):
        return findings
    abs_p = _safe_existing_repo_file(repo_dir, rel_path)
    if not abs_p or os.path.getsize(abs_p) > 512 * 1024:
        return findings
    try:
        with open(abs_p, "r", encoding="utf-8", errors="ignore") as fh:
            for idx, line in enumerate(fh, start=1):
                for rule_id, severity, category, pattern, msg, rec in SECURITY_AND_HYGIENE_RULES:
                    if pattern.search(line):
                        findings.append({
                            "rule": rule_id,
                            "severity": severity,
                            "category": category,
                            "file": rel_path,
                            "line": idx,
                            "message": msg,
                            "recommendation": rec,
                            "snippet": line.strip()[:160],
                        })
    except OSError:
        pass
    return findings


def _extract_frontmatter_field(md_text: str, field: str) -> Optional[str]:
    if not md_text.startswith("---"):
        return None
    m = re.match(r"^---\s*\r?\n([\s\S]*?)\r?\n---", md_text)
    if not m:
        return None
    fm = m.group(1)
    fm_match = re.search(rf"^{re.escape(field)}\s*:\s*([^\r\n#]+)", fm, re.MULTILINE)
    return fm_match.group(1).strip().strip("'\"") if fm_match else None


def _check_design_consistency(repo_dir: str, changed_files: List[Dict[str, str]]) -> List[Dict[str, Any]]:
    inconsistencies: List[Dict[str, Any]] = []
    link_pattern = re.compile(r"\[[^\]]+\]\(([^)]+)\)")

    canonical_repo = os.path.realpath(repo_dir)
    # 1. Check broken relative Markdown links in changed .md files
    for item in changed_files:
        rel_path = item["path"]
        if not rel_path.lower().endswith(".md"):
            continue
        abs_p = _safe_existing_repo_file(canonical_repo, rel_path)
        if not abs_p:
            continue
        try:
            with open(abs_p, "r", encoding="utf-8", errors="ignore") as fh:
                content = fh.read()
        except OSError:
            continue

        file_dir = os.path.dirname(abs_p)
        for m in link_pattern.finditer(content):
            target = m.group(1).strip().split("#")[0].split("?")[0]
            if not target or target.startswith(("http://", "https://", "mailto:", "file://", "#")):
                continue
            resolved_rel = os.path.realpath(os.path.normpath(os.path.join(file_dir, target)))
            resolved_root = os.path.realpath(os.path.normpath(os.path.join(canonical_repo, target.lstrip("/"))))
            rel_in_repo = (
                os.path.commonpath([canonical_repo, resolved_rel]) == canonical_repo
                and os.path.exists(resolved_rel)
            )
            root_in_repo = (
                os.path.commonpath([canonical_repo, resolved_root]) == canonical_repo
                and os.path.exists(resolved_root)
            )
            if not rel_in_repo and not root_in_repo:
                inconsistencies.append({
                    "rule": "BROKEN_DOC_LINK",
                    "severity": "medium",
                    "category": "consistency",
                    "file": rel_path,
                    "message": f"Relative link target '{target}' does not exist in the repository.",
                    "recommendation": "Update the link path or create the referenced document/file.",
                })

    # 2. Cross-check docs/projects/*/program.json against SOW / Implementation Plan frontmatter & referenced docs
    projects_root = os.path.join(canonical_repo, "docs", "projects")
    if os.path.isdir(projects_root) and not os.path.islink(projects_root) and not os.path.islink(os.path.join(canonical_repo, "docs")):
        for slug in sorted(os.listdir(projects_root)):
            manifest_rel = f"docs/projects/{slug}/program.json"
            manifest_path = _safe_existing_repo_file(canonical_repo, manifest_rel)
            if not manifest_path:
                continue
            try:
                with open(manifest_path, "r", encoding="utf-8") as fh:
                    manifest = json.load(fh)
            except Exception:
                continue

            gates = manifest.get("gates", {})
            req = gates.get("requirements", {})
            req_doc = req.get("docPath")
            if req_doc:
                abs_req = _safe_existing_repo_file(canonical_repo, req_doc)
                if not abs_req:
                    inconsistencies.append({
                        "rule": "MISSING_MANIFEST_DOC",
                        "severity": "high",
                        "category": "consistency",
                        "file": manifest_rel,
                        "message": f"program.json references requirements doc '{req_doc}' which does not exist inside the repository.",
                        "recommendation": "Create the missing document or fix `gates.requirements.docPath`.",
                    })
                else:
                    with open(abs_req, "r", encoding="utf-8", errors="ignore") as fh:
                        fm_status = _extract_frontmatter_field(fh.read(), "status")
                    gate_status = req.get("status")
                    if fm_status and gate_status and fm_status.lower() != gate_status.lower():
                        inconsistencies.append({
                            "rule": "GATE_FRONTMATTER_MISMATCH",
                            "severity": "medium",
                            "category": "consistency",
                            "file": req_doc,
                            "message": f"Frontmatter status ('{fm_status}') disagrees with program.json requirements gate ('{gate_status}').",
                            "recommendation": "Synchronize YAML frontmatter status with program.json.",
                        })

            for wp in manifest.get("workPackages", []):
                for field in ("designDoc", "specPath"):
                    p = wp.get(field)
                    if p and not _safe_existing_repo_file(canonical_repo, p):
                        inconsistencies.append({
                            "rule": "MISSING_WORK_PACKAGE_REF",
                            "severity": "medium",
                            "category": "consistency",
                            "file": manifest_rel,
                            "message": f"Work package '{wp.get('id')}' references missing {field} '{p}'.",
                            "recommendation": f"Create '{p}' or update `{field}` in program.json.",
                        })

    return inconsistencies


def _is_standard_or_exempt_file(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    lower = norm.lower()
    parts = [p for p in lower.split("/") if p]
    if not parts:
        return True
    base = parts[-1]

    # CI/CD workflows & repo automation
    if parts[0] in (".github", ".circleci") or base.startswith("cloudbuild"):
        return True

    # Standard root/toolchain/framework entrypoints
    if base in STANDARD_ROOT_OR_TOOL_FILES or base in STANDARD_ENTRYPOINT_BASENAMES:
        return True

    # Config filename prefixes handled by external runtimes/toolchains
    if (
        base.startswith((
            "dockerfile", "docker-compose", "compose.", "requirements",
            "tsconfig", "karma.conf", "jest.config", "vitest.config",
            "vite.config", "webpack.config", "babel.config",
            ".eslintrc", "eslint.config", ".prettierrc", ".stylelintrc",
            "browserslist", ".browserslistrc",
        ))
    ):
        return True

    # Root-level .env template is standard; nested duplicate .env templates are still checked
    if len(parts) == 1 and base in (".env.example", ".env.sample", ".env.template", ".env"):
        return True

    # Test files (invoked by test runners)
    if any(seg in ("tests", "__tests__", "test", "spec", "e2e") for seg in parts[:-1]):
        return True
    if base.startswith("test_") or "_test." in base or ".test." in base or ".spec." in base:
        return True

    # Static web assets
    if any(seg in STATIC_ASSET_DIRS for seg in parts[:-1]):
        return True

    # Ordered DB migration directories executed sequentially by migration tools
    if any(marker in lower for marker in SEQUENTIAL_MIGRATION_MARKERS):
        return True

    # Canonical documentation & review artifacts
    if lower.startswith(("docs/reviews/", "docs/adr/")):
        return True
    if len(parts) == 4 and parts[0] == "docs" and parts[1] == "projects" and base in CANONICAL_PROJECT_DOCS:
        return True

    return False


def _resolve_rel(src_dir: str, raw_target: str) -> str:
    cleaned = raw_target.strip().strip("'\"").replace("\\", "/")
    cleaned = cleaned.split("#", 1)[0].split("?", 1)[0].strip()
    if not cleaned:
        return ""
    joined = os.path.normpath(os.path.join(src_dir, cleaned)) if src_dir else os.path.normpath(cleaned)
    return joined.replace("\\", "/").lstrip("./")


def _extract_file_references(src_rel: str, content: str) -> Tuple[set[str], set[str]]:
    """
    Extracts normalized lowercase reference tokens from a text file:
      - all_tokens: paths, basenames, dotted module names, resolved relative paths
      - import_tokens: targets extracted specifically from import/require/include/source directives
    """
    all_tokens: set[str] = set()
    import_tokens: set[str] = set()
    src_dir = os.path.dirname(src_rel.replace("\\", "/"))

    def _add_path_variants(target: str, is_import: bool = False) -> None:
        t = target.strip().replace("\\", "/").lower()
        if not t or t.startswith(("http://", "https://", "mailto:")):
            return
        t_clean = t.lstrip("./")
        if t_clean:
            all_tokens.add(t_clean)
            no_ext, ext = os.path.splitext(t_clean)
            if ext and no_ext:
                all_tokens.add(no_ext)
            if is_import:
                import_tokens.add(t_clean)
                if ext and no_ext:
                    import_tokens.add(no_ext)
                base_name = os.path.basename(t_clean)
                if base_name:
                    import_tokens.add(base_name)
                    b_stem, _ = os.path.splitext(base_name)
                    if b_stem:
                        import_tokens.add(b_stem)

        if t.startswith(("./", "../")) or (is_import and "/" not in t and "." in t):
            resolved = _resolve_rel(src_dir, t)
            if resolved and not resolved.startswith(".."):
                all_tokens.add(resolved)
                r_no_ext, r_ext = os.path.splitext(resolved)
                if r_ext and r_no_ext:
                    all_tokens.add(r_no_ext)
                if is_import:
                    import_tokens.add(resolved)
                    if r_ext and r_no_ext:
                        import_tokens.add(r_no_ext)

    # 1. General path/filename/module tokens
    for tok in re.findall(r"[A-Za-z0-9_.\-/\\]+", content):
        if len(tok) < 2:
            continue
        norm_tok = tok.replace("\\", "/")
        if norm_tok.startswith(("./", "../")):
            _add_path_variants(norm_tok, is_import=False)
        else:
            low = norm_tok.lower().strip("/")
            if not low:
                continue
            all_tokens.add(low)
            if "/" in low:
                no_ext, ext = os.path.splitext(low)
                if ext and no_ext:
                    all_tokens.add(no_ext)

    # 2. Python relative & absolute imports
    for m in re.finditer(r"^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+([^\r\n#]+)", content, re.MULTILINE):
        dots, mod_part, names_part = m.group(1), m.group(2), m.group(3)
        base_dir = src_dir
        for _ in range(len(dots) - 1):
            base_dir = os.path.dirname(base_dir)
        mod_rel = mod_part.replace(".", "/")
        mod_resolved = _resolve_rel(base_dir, mod_rel) if mod_rel else base_dir.replace("\\", "/")
        if mod_resolved:
            _add_path_variants(mod_resolved, is_import=True)
            import_tokens.add(mod_resolved.replace("/", "."))
        for raw_name in names_part.replace("(", "").replace(")", "").split(","):
            sym = raw_name.strip().split(" as ")[0].strip()
            if sym and sym != "*":
                sub_rel = _resolve_rel(mod_resolved, sym) if mod_resolved else sym.lower()
                if sub_rel:
                    _add_path_variants(sub_rel, is_import=True)
                import_tokens.add(sym.lower())

    for m in re.finditer(r"^\s*from\s+([A-Za-z0-9_][A-Za-z0-9_.]*)\s+import\s+([^\r\n#]+)", content, re.MULTILINE):
        mod, names_part = m.group(1).lower(), m.group(2)
        import_tokens.add(mod)
        import_tokens.add(mod.replace(".", "/"))
        import_tokens.add(mod.split(".")[-1])
        all_tokens.add(mod)
        all_tokens.add(mod.replace(".", "/"))
        for raw_name in names_part.replace("(", "").replace(")", "").split(","):
            sym = raw_name.strip().split(" as ")[0].strip().lower()
            if sym and sym != "*":
                import_tokens.add(sym)
                import_tokens.add(f"{mod}.{sym}")
                import_tokens.add(f"{mod.replace('.', '/')}/{sym}")
                all_tokens.add(f"{mod}.{sym}")
                all_tokens.add(f"{mod.replace('.', '/')}/{sym}")

    for m in re.finditer(r"^\s*import\s+([A-Za-z0-9_.,\s]+)", content, re.MULTILINE):
        for raw_mod in m.group(1).split(","):
            mod = raw_mod.strip().split(" as ")[0].strip().lower()
            if mod and re.match(r"^[a-z0-9_.]+$", mod):
                import_tokens.add(mod)
                import_tokens.add(mod.replace(".", "/"))
                import_tokens.add(mod.split(".")[-1])
                all_tokens.add(mod)
                all_tokens.add(mod.replace(".", "/"))

    # 3. JS/TS/Angular/CSS/PHP/C imports, requires, template/style URLs
    for m in re.finditer(
        r"(?:from|require|import|@import|@use|@forward|include|include_once|require_once|templateUrl\s*:|styleUrl\s*:)\s*\(?\s*['\"]([^'\"]+)['\"]",
        content,
    ):
        _add_path_variants(m.group(1), is_import=True)

    for m in re.finditer(r"styleUrls\s*:\s*\[([^\]]+)\]", content):
        for s in re.findall(r"['\"]([^'\"]+)['\"]", m.group(1)):
            _add_path_variants(s, is_import=True)

    # 4. Shell / Makefile / SQL runner file inclusions (`source`, `. `, `\i`, `@script.sql`)
    for m in re.finditer(r"(?:^|[;&|]\s*)(?:source|\.|\\i|@@?)\s+['\"]?([^\s'\";]+)['\"]?", content, re.MULTILINE):
        _add_path_variants(m.group(1), is_import=True)

    # 5. Relative Markdown links `[label](path)`
    for m in re.finditer(r"\[[^\]]+\]\(([^)]+)\)", content):
        target = m.group(1).strip().split("#", 1)[0].split("?", 1)[0]
        if target and not target.startswith(("http://", "https://", "mailto:", "file://")):
            _add_path_variants(target, is_import=False)
            resolved = _resolve_rel(src_dir, target)
            if resolved and not resolved.startswith(".."):
                all_tokens.add(resolved)

    return all_tokens, import_tokens


def find_unused_files(
    repo_dir: str,
    changed_files: Optional[List[Dict[str, str]]] = None,
    subdir: Optional[str] = None,
    max_files: int = 1500,
) -> Dict[str, Any]:
    """
    Deterministically scans the repository for potentially unused, orphaned, redundant,
    or leftover files by building a whole-repository reference index across code, config,
    scripts, CI, and documentation.
    """
    if not repo_dir or not os.path.isdir(repo_dir):
        raise ValueError(f"Repository directory not found: {repo_dir}")

    real_repo = os.path.realpath(repo_dir)
    all_rel_paths: List[str] = []
    truncated_scan = False

    for root, dirs, fnames in os.walk(real_repo):
        dirs[:] = sorted(d for d in dirs if d not in UNUSED_SKIP_DIRS)
        for fn in sorted(fnames):
            full = os.path.join(root, fn)
            if os.path.islink(full):
                continue
            rel = os.path.relpath(full, real_repo).replace("\\", "/")
            all_rel_paths.append(rel)
            if len(all_rel_paths) >= max_files:
                truncated_scan = True
                break
        if truncated_scan:
            break

    changed_set = {item["path"] for item in (changed_files or []) if item.get("path")}
    basename_to_paths: Dict[str, List[str]] = {}
    for rel in all_rel_paths:
        basename_to_paths.setdefault(os.path.basename(rel).lower(), []).append(rel)

    code_refs: Dict[str, set[str]] = {}
    doc_refs: Dict[str, set[str]] = {}
    import_refs: Dict[str, set[str]] = {}
    file_contents_head: Dict[str, str] = {}

    for rel in all_rel_paths:
        if not _is_scannable(rel):
            continue
        full = os.path.join(real_repo, rel)
        try:
            if not os.path.isfile(full) or os.path.getsize(full) > 512 * 1024:
                continue
            with open(full, "r", encoding="utf-8", errors="ignore") as fh:
                content = fh.read()
        except OSError:
            continue

        file_contents_head[rel] = content[:4000]
        _, ext = os.path.splitext(rel.lower())
        is_doc = ext in DOC_EXTENSIONS
        all_toks, imp_toks = _extract_file_references(rel, content)

        target_map = doc_refs if is_doc else code_refs
        for tok in all_toks:
            target_map.setdefault(tok, set()).add(rel)
        if not is_doc:
            for tok in imp_toks:
                import_refs.setdefault(tok, set()).add(rel)

    subdir_prefix = ""
    if subdir:
        cleaned_sub = subdir.replace("\\", "/").strip("/")
        if cleaned_sub:
            subdir_prefix = cleaned_sub + "/"

    findings: List[Dict[str, Any]] = []
    for rel in all_rel_paths:
        if subdir_prefix and not (rel == subdir_prefix[:-1] or rel.startswith(subdir_prefix)):
            continue
        if not _is_scannable(rel):
            continue

        lower = rel.lower()
        base = os.path.basename(lower)
        stem, ext = os.path.splitext(base)
        rel_no_ext = os.path.splitext(lower)[0]
        is_leftover_name = bool(LEFTOVER_FILENAME_RE.search(base))
        is_changed = rel in changed_set

        if not is_leftover_name and _is_standard_or_exempt_file(rel):
            continue

        # Build lookup keys for this file
        # Only allow extensionless matching (e.g. `import ... from './foo'`) for code modules,
        # NEVER for backup/leftover files (`app.json.bak` must NOT match `app.json`) or configs.
        path_keys: set[str] = {lower}
        allow_no_ext = (ext in CODE_EXTENSIONS) and not is_leftover_name
        if allow_no_ext and rel_no_ext:
            path_keys.add(rel_no_ext)
        if ext == ".py" and not is_leftover_name:
            dotted = rel_no_ext.replace("/", ".")
            path_keys.add(dotted)
            for strip_prefix in ("src.", "app.", "lib."):
                if dotted.startswith(strip_prefix):
                    stripped = dotted[len(strip_prefix):]
                    path_keys.add(stripped)
                    path_keys.add(stripped.replace(".", "/"))
        if "/" in lower:
            parent_dir = os.path.basename(os.path.dirname(lower))
            if parent_dir:
                path_keys.add(f"{parent_dir}/{base}")
                if allow_no_ext and stem:
                    path_keys.add(f"{parent_dir}/{stem}")
                    if ext == ".py":
                        path_keys.add(f"{parent_dir}.{stem}")

        siblings = [p for p in basename_to_paths.get(base, []) if p != rel]
        is_duplicated_base = len(siblings) > 0

        general_keys = set(path_keys)
        if not is_duplicated_base:
            general_keys.add(base)

        imp_keys = set(path_keys)
        if not is_duplicated_base and ext in CODE_EXTENSIONS and stem not in GENERIC_STEMS and len(stem) >= 3:
            imp_keys.add(stem)

        code_referrers: set[str] = set()
        for k in general_keys:
            code_referrers.update(code_refs.get(k, set()))
        for k in imp_keys:
            code_referrers.update(import_refs.get(k, set()))
        code_referrers.discard(rel)

        doc_referrers: set[str] = set()
        for k in general_keys:
            doc_referrers.update(doc_refs.get(k, set()))
        doc_referrers.discard(rel)

        if code_referrers:
            continue

        # Backup / leftover filename with no code references
        if is_leftover_name:
            findings.append({
                "rule": "BACKUP_OR_LEFTOVER_FILE",
                "severity": "medium",
                "category": "unused_files",
                "file": rel,
                "changedOnBranch": is_changed,
                "docReferences": sorted(doc_referrers)[:5],
                "message": f"File '{rel}' matches a backup/deprecated/leftover naming pattern and has no code or config references.",
                "recommendation": "Verify it is no longer needed and remove it to keep the repository clean.",
            })
            continue

        # Standalone executable script / entrypoint check
        head = file_contents_head.get(rel, "")
        looks_like_entrypoint = bool(head.startswith("#!") or ENTRYPOINT_CONTENT_RE.search(head))
        if looks_like_entrypoint:
            if doc_referrers:
                # Standalone CLI/app entrypoint documented in README or install guide -> active
                continue
            findings.append({
                "rule": "UNREFERENCED_ENTRYPOINT",
                "severity": "medium" if is_changed else "low",
                "category": "unused_files",
                "file": rel,
                "changedOnBranch": is_changed,
                "docReferences": [],
                "message": f"Standalone script/entrypoint '{rel}' is not referenced by any other file, CI/build config, or documentation.",
                "recommendation": "Document how it is run (e.g. in README/install guide or Makefile) or remove it if obsolete.",
            })
            continue

        # Orphaned documentation file
        if ext in DOC_EXTENSIONS:
            if doc_referrers:
                continue
            findings.append({
                "rule": "ORPHANED_DOCUMENT",
                "severity": "medium" if is_changed else "low",
                "category": "unused_files",
                "file": rel,
                "changedOnBranch": is_changed,
                "docReferences": [],
                "message": f"Documentation file '{rel}' is not linked from any README, program.json, or other file.",
                "recommendation": "Link it from the relevant index/plan document or remove it if superseded.",
            })
            continue

        # Redundant duplicate config/env file (e.g. nested .env.example after consolidating to root .env.example)
        if is_duplicated_base and (base.startswith(".env") or classify_file(rel) == "config_iac"):
            findings.append({
                "rule": "REDUNDANT_CONFIG_FILE",
                "severity": "medium",
                "category": "unused_files",
                "file": rel,
                "changedOnBranch": is_changed,
                "duplicateSiblings": sorted(siblings)[:5],
                "docReferences": sorted(doc_referrers)[:5],
                "message": (
                    f"Config/env file '{rel}' has no direct code references and duplicates filename '{base}' "
                    f"(also present at {', '.join(sorted(siblings)[:3])})."
                ),
                "recommendation": "Consolidate configuration into the canonical file and delete this redundant copy.",
            })
            continue

        # File mentioned only in docs, never imported/used in code/config/scripts
        if doc_referrers:
            findings.append({
                "rule": "DOC_ONLY_REFERENCED_FILE",
                "severity": "medium" if is_changed else "low",
                "category": "unused_files",
                "file": rel,
                "changedOnBranch": is_changed,
                "docReferences": sorted(doc_referrers)[:5],
                "message": (
                    f"File '{rel}' is mentioned in documentation ({', '.join(sorted(doc_referrers)[:3])}) "
                    "but has no references in application code, scripts, or build/runtime configs."
                ),
                "recommendation": "Verify whether this file is invoked manually/dynamically or was superseded and should be removed along with stale doc references.",
            })
            continue

        findings.append({
            "rule": "UNUSED_FILE",
            "severity": "medium" if is_changed else "low",
            "category": "unused_files",
            "file": rel,
            "changedOnBranch": is_changed,
            "docReferences": [],
            "message": f"No references to '{rel}' were found in any other code, config, script, or documentation file.",
            "recommendation": "Verify whether it is dynamically loaded or obsolete; delete it if no longer used.",
        })

    severity_order = {"critical": 0, "high": 1, "medium": 2, "low": 3}
    findings.sort(
        key=lambda x: (
            0 if x.get("changedOnBranch") else 1,
            severity_order.get(x["severity"], 9),
            x["file"],
        )
    )

    return {
        "scannedFileCount": len(all_rel_paths),
        "truncatedScan": truncated_scan,
        "unusedFileCount": len(findings),
        "unusedFiles": findings[:80],
    }


def run_security_and_consistency_scan(
    repo_dir: str,
    changed_files: List[Dict[str, str]],
    raw_diffs: List[str],
    untracked_files: List[str],
) -> Dict[str, Any]:
    security_findings: List[Dict[str, Any]] = []
    seen = set()

    for diff_text in raw_diffs:
        for f in _scan_added_lines_in_diff(diff_text):
            key = (f["rule"], f["file"], f["line"])
            if key not in seen:
                seen.add(key)
                security_findings.append(f)

    for u_rel in untracked_files:
        for f in _scan_untracked_file(repo_dir, u_rel):
            key = (f["rule"], f["file"], f["line"])
            if key not in seen:
                seen.add(key)
                security_findings.append(f)

    consistency_findings = _check_design_consistency(repo_dir, changed_files)
    unused_scan = find_unused_files(repo_dir, changed_files=changed_files)

    severity_order = {"critical": 0, "high": 1, "medium": 2, "low": 3}
    security_findings.sort(key=lambda x: (severity_order.get(x["severity"], 9), x["file"], x.get("line", 0)))
    consistency_findings.sort(key=lambda x: (severity_order.get(x["severity"], 9), x["file"]))

    return {
        "securityCount": len(security_findings),
        "consistencyCount": len(consistency_findings),
        "unusedFileCount": unused_scan["unusedFileCount"],
        "securityFindings": security_findings[:80],
        "consistencyFindings": consistency_findings[:50],
        "unusedFiles": unused_scan["unusedFiles"],
    }


def get_single_file_diff(repo_dir: str, rel_path: str, base_branch: Optional[str] = None) -> Dict[str, Any]:
    clean = rel_path.lstrip("/")
    if ".." in clean.split("/") or ".git" in clean.split("/"):
        raise ValueError("Invalid file path.")

    _, branch_out, _ = _run_git(repo_dir, ["rev-parse", "--abbrev-ref", "HEAD"])
    current_branch = branch_out.strip() or "HEAD"
    resolved_base = detect_base_branch(repo_dir, current_branch, base_branch)

    diffs: List[str] = []
    if resolved_base and resolved_base != "HEAD" and resolved_base != current_branch:
        rc_mb, mb_out, _ = _run_git(repo_dir, ["merge-base", resolved_base, "HEAD"])
        mb = mb_out.strip() if rc_mb == 0 else resolved_base
        rc_d, out_d, _ = _run_git(repo_dir, ["diff", "--unified=5", f"{mb}...HEAD", "--", clean])
        if rc_d == 0 and out_d.strip():
            diffs.append(f"### Committed Branch Diff\n```diff\n{out_d.strip()}\n```")

    _, staged, _ = _run_git(repo_dir, ["diff", "--cached", "--unified=5", "--", clean])
    if staged.strip():
        diffs.append(f"### Staged Diff\n```diff\n{staged.strip()}\n```")

    _, unstaged, _ = _run_git(repo_dir, ["diff", "--unified=5", "--", clean])
    if unstaged.strip():
        diffs.append(f"### Unstaged Diff\n```diff\n{unstaged.strip()}\n```")

    return {
        "file": clean,
        "branch": current_branch,
        "baseBranch": resolved_base,
        "diff": "\n\n".join(diffs) if diffs else "(No git diff — file may be untracked or unchanged; use read_repo_file.)",
    }
