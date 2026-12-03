"""Territory glob expansion must not depend on the interpreter.

`Path.glob("source/**")` returned directories only on CPython 3.11 and files too on
3.13+ (gh-70303). On 3.11 the verifier built an EMPTY corpus and answered
"insufficient evidence" for a service whose sources exist — a wrong verdict with no
error. These tests pin the normalisation, so the regression cannot come back by way
of the interpreter the CI matrix still runs.
"""
from pathlib import Path

from verifier.glob_expand import expand_globs, normalize_glob


def test_trailing_doublestar_is_widened():
    assert normalize_glob("source/**") == "source/**/*"
    assert normalize_glob("source/**/") == "source/**/*"
    assert normalize_glob("**") == "**/*"


def test_non_doublestar_patterns_are_untouched():
    for pattern in ["source/*.py", "src/**/mod.py", "Dockerfile", "**/*.py"]:
        assert normalize_glob(pattern) == pattern


def test_files_under_a_trailing_doublestar_are_found(tmp_path: Path):
    (tmp_path / "source" / "config").mkdir(parents=True)
    (tmp_path / "source" / "main.py").write_text("x = 1\n", encoding="utf-8")
    (tmp_path / "source" / "config" / "settings.yaml").write_text("a: 1\n", encoding="utf-8")

    found = {p.relative_to(tmp_path).as_posix() for p in expand_globs(tmp_path, ["source/**"]) if p.is_file()}

    assert found == {"source/main.py", "source/config/settings.yaml"}


def test_expansion_is_deduplicated_across_overlapping_globs(tmp_path: Path):
    (tmp_path / "a.py").write_text("x = 1\n", encoding="utf-8")
    paths = expand_globs(tmp_path, ["*.py", "**", "**/*"])
    files = [p for p in paths if p.is_file()]
    assert len(files) == len(set(files)) == 1


def test_expand_globs_normalises_before_globbing(tmp_path: Path, monkeypatch):
    """The normalisation step inside `expand_globs`, with no interpreter dependency.

    `test_files_under_a_trailing_doublestar_are_found` needs CPython <= 3.12 to fail:
    from 3.13 `Path.glob("source/**")` yields files too (gh-70303), and 3.13 is the only
    interpreter `service-knowledge-tests.yml` runs. This one watches the pattern that
    actually reaches `Path.glob`, so it fails on every interpreter once `expand_globs`
    stops normalising. What it does NOT cover is whether the three call sites still route
    through `expand_globs` — that is `test_source_corpus_and_gate_route_through_it` below.
    """
    seen: list[str] = []
    original_glob = Path.glob

    def spy(self: Path, pattern: str, **kwargs: object):
        seen.append(pattern)
        return original_glob(self, pattern, **kwargs)

    monkeypatch.setattr(Path, "glob", spy)
    (tmp_path / "source").mkdir()
    (tmp_path / "source" / "main.py").write_text("x = 1\n", encoding="utf-8")

    expand_globs(tmp_path, ["source/**"])

    assert seen == ["source/**/*"], f"the call site must widen before globbing, got {seen}"


def test_source_corpus_and_gate_route_through_the_helper(tmp_path: Path, monkeypatch):
    """The three call sites, which the interpreter behaviour cannot pin.

    Reverting `verifier/source_corpus.py` or `verifier/gate.py` to `base_dir.glob(pattern)`
    leaves every other test in this file green (measured: 165 passed on 3.14 with all three
    call sites reverted), so the empty-corpus defect could return to the <= 3.12 consumers
    this fix exists for while CI stays green. This asserts the wiring directly instead of
    observing the interpreter.
    """
    from verifier import __main__ as verifier_main, gate, source_corpus

    (tmp_path / "source").mkdir()
    (tmp_path / "source" / "main.py").write_text("x = 1\n", encoding="utf-8")

    reached: list[tuple[str, list[str]]] = []

    for module, name in (
        (source_corpus, "expand_globs"),
        (gate, "expand_globs"),
        (verifier_main, "expand_globs"),
    ):
        original = getattr(module, name)

        def spy(base_dir, globs, _orig=original, _label=module.__name__):
            reached.append((_label, list(globs)))
            return _orig(base_dir, globs)

        monkeypatch.setattr(module, name, spy)

    source_corpus.SourceCorpus.from_globs(tmp_path, ["source/**"])
    assert [label for label, _ in reached] == ["verifier.source_corpus"], reached

    reached.clear()
    gate.source_fingerprint(tmp_path, ["source/**"])
    assert [label for label, _ in reached] == ["verifier.gate"], reached

    reached.clear()
    verifier_main._load_corpus(["source/**"], tmp_path, tmp_path / "SKILL.md", tmp_path / "current.md")
    # `_load_corpus` unions several candidate base dirs, so one call per existing base dir.
    assert reached and {label for label, _ in reached} == {"verifier.__main__"}, reached
