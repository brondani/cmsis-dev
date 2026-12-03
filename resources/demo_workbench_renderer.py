"""Verify and record CMSIS-Dev scenes using the pinned desktop and media pipeline."""
import base64
import difflib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tempfile
import time
import zipfile

import release_renderer as renderer


class SceneFailure(Exception):
    def __init__(self, error, context):
        super().__init__(str(error))
        self.context = context


def editor_state(probe):
    try:
        return json.loads((probe / "editor-state.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def verify_source(probe, command, source, label, timeout=15):
    deadline = time.monotonic() + timeout
    while True:
        current = editor_state(probe)
        line = source["line"]
        text = current.get("lines", {}).get(str(line)) or ""
        if (current.get("activeFile") == source["file"]
                and (command != "workbench.action.quickOpen" or current.get("cursorLine") == line)
                and any(visible["start"] <= line <= visible["end"] for visible in current.get("visibleRanges", []))
                and source["contains"] in text):
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(f"{label}: source assertion failed for {source['file']}:{line}")
        time.sleep(0.1)


def prepare_editor(scratch, inputs, script):
    editor = renderer.editor_input(inputs, scratch)
    if (inputs / "artifacts").is_dir():
        packs = inputs / "packs"
        flags, _, identifier, version = renderer.install_vsix(editor, inputs / "artifacts", scratch)
        if packs.is_dir():
            settings = scratch / "profile/User/settings.json"
            profile = json.loads(settings.read_text())
            profile.update({"cmsis-csolution.useWebServices": False,
                            "cmsis-csolution.environmentVariables": {"CMSIS_PACK_ROOT": str(packs)}})
            settings.write_text(json.dumps(profile))
        with zipfile.ZipFile(inputs / "artifacts/primary.vsix") as package:
            manifest = json.loads(package.read("extension/package.json"))
        editor_env = renderer.recording_profile(manifest, script, inputs, scratch)
        if packs.is_dir():
            editor_env["CMSIS_PACK_ROOT"] = str(packs)
        return (editor, flags, identifier, version, editor_env,
                manifest.get("displayName") or manifest["name"], "VS CODE EXTENSION DEMO")
    # The probe uses an installed built-in extension as its readiness check.
    markdown = json.loads((editor / "resources/app/extensions/markdown-language-features/package.json").read_text())
    identifier = f"{markdown['publisher']}.{markdown['name']}"
    renderer.write_settings(scratch)
    flags = ["--no-sandbox", "--disable-updates", "--disable-telemetry", "--disable-workspace-trust",
             f"--user-data-dir={scratch / 'profile'}", f"--extensions-dir={scratch / 'extensions'}"]
    return editor, flags, identifier, markdown["version"], None, "Workspace demo", "WORKSPACE DEMO"


# Only the small, approved built-in catalog can be invoked without a VSIX.
def workbench_keys():
    catalog = json.loads(Path(__file__).with_name("demo_workbench_commands.json").read_text())
    return {command: spec["shortcut"] for command, spec in catalog.items()}


def launch_scene(page, pointer, command, commands, *, workbench):
    if workbench:
        renderer.key(pointer.env, commands[command])
        return
    label = commands[command]
    renderer.quick_pick(page, pointer, "ctrl+shift+p", label.rstrip(".…"), label,
                        view=command.endswith(".focus"))


def visible_frames(page):
    """Include nested webview documents, but not a retained background editor."""
    from playwright.sync_api import Error

    def visit(frame, name):
        yield frame, name
        for child in frame.child_frames:
            try:
                host = child.frame_element()
                if not host.is_visible():
                    continue
                title = host.get_attribute("aria-label") or host.get_attribute("title")
            except Error:
                if page.is_closed():
                    raise
                continue  # VS Code replaces the initial webview frame when it is ready.
            yield from visit(child, f"{name} / {title[:100] if title else 'frame'}")

    yield from visit(page.main_frame, "Workbench")


def display_variant(text):
    """Match the whole name with an optional display suffix, never a partial identifier."""
    base = re.sub(r"(?:\.\.\.|…)$", "", text.strip()).rstrip()
    if not base:
        return re.compile(r"(?!)")
    words = r"\s+".join(re.escape(word) for word in base.split())
    return re.compile(r"^" + words + r"(?:\s+\([^()\n]{1,80}\))?(?:\.\.\.|…)?$")


def label_candidates(page, text, variant, click, scope):
    from playwright.sync_api import Error

    frames = [(scope, "picker")] if scope is not None else visible_frames(page)
    for frame, name in frames:
        try:
            matches = frame.get_by_text(variant or text, exact=variant is None).filter(visible=True)
            if click and not variant and not matches.count():
                matches = frame.get_by_label(text, exact=True).filter(visible=True)
            for match in matches.all():
                if variant:
                    actual = " ".join(match.inner_text(timeout=1000).split())
                    if not variant.fullmatch(actual):
                        continue
                    # Keep subsequent pointer/viewport operations bound to this full label,
                    # even if the UI reorders its choices between lookup and interaction.
                    yield frame.get_by_text(actual, exact=True).filter(visible=True), name, actual
                else:
                    yield match, name, text
        except Error:
            if scope is not None or not frame.is_detached():
                raise


def control_name(match):
    return match.evaluate("""el => {
        const c = el.closest('button,select,input,[role=button],[role=combobox]');
        if (!c) return '';
        return (c.getAttribute('aria-label') || [...(c.labels || [])].map(l => l.innerText).join(' ') ||
            (c.getAttribute('aria-labelledby') || '').split(/\\s+/).map(id => document.getElementById(id)?.innerText || '').join(' ')).trim();
    }""", timeout=1000)


def result_controls(page, text):
    return {name for match, _, _ in label_candidates(page, text, None, False, None)
            if (name := control_name(match))}


def find_label(page, text, *, viewport=False, timeout=0, unique=False, scope=None, control=None):
    from playwright.sync_api import expect

    deadline = time.monotonic() + timeout
    while True:
        for variant in (None, display_variant(text)):
            found = list(label_candidates(page, text, variant, unique, scope))
            if control:
                found = [entry for entry in found if control_name(entry[0]) == control]
            if not found:
                continue
            if len(found) > 1 and (unique or variant or control):
                details = ", ".join(f"{actual!r} in {name}" for _, name, actual in found[:5])
                raise RuntimeError(f"ambiguous label {text!r}: {details}")
            for match, _, actual in found:
                if viewport:
                    try:
                        expect(match).to_be_in_viewport(timeout=100)
                    except AssertionError:
                        continue
                return match, actual
            break  # An exact label exists; do not substitute another entry for it.
        if time.monotonic() >= deadline:
            return None
        page.wait_for_timeout(100)


def frame_evidence(page, target):
    frames = []
    for frame, name in visible_frames(page):
        try:
            # innerText alone includes offscreen rows and controls behind overlays.
            labels = frame.locator("body").evaluate("""body => {
                const labels = new Set();
                const nodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
                const range = document.createRange();
                for (let node; (node = nodes.nextNode()) && labels.size < 512;) {
                    const text = node.textContent.trim();
                    if (!text || text.length > 200) continue;
                    range.selectNodeContents(node);
                    const rect = range.getBoundingClientRect();
                    if (!rect.width || !rect.height) continue;
                    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
                    if (hit && node.parentElement.contains(hit)) labels.add(text);
                }
                return [...labels];
            }""", timeout=500)
        except Exception:
            continue
        closest = difflib.get_close_matches(target, labels, n=3, cutoff=0.5)
        frames.append({"frame": name, "nearbyLabels": closest, "textSample": labels[:24]})
        if len(frames) == 24:
            break
    return frames


def record(scratch, inputs, workspace, script, output, operation):
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError

    editor, flags, identifier, version, editor_env, title, caption = prepare_editor(scratch, inputs, script)
    scenes = script["scenes"]
    bindings = json.loads((inputs / "labels.json").read_text()) if operation == "record" else {}

    def check_binding(key, requested, actual):
        if operation == "verify":
            if actual != requested:
                bindings[key] = actual
        elif actual != bindings.get(key, requested):
            raise RuntimeError(f"{key}: preflight matched {bindings.get(key, requested)!r}, but recording matched {actual!r}")
    probe = renderer.configure_probe(scratch, flags, identifier, version, recording=True)
    # The release probe handles activation and localized labels only. Our
    # observer samples editor state for source assertions and failure reports.
    (probe / "sources.json").write_text(json.dumps([s["source"] for s in scenes if "source" in s]))
    (probe / "probe.js").rename(probe / "release-probe.js")
    shutil.copyfile(Path(__file__).with_name("demo_workbench_probe.js"), probe / "probe.js")
    pronunciations = script.get("pronunciations")
    with renderer.desktop(editor, flags, workspace, scratch, editor_env=editor_env) as (env, page):
        ready = renderer.wait_probe(probe / "ready.json", f"activation of {identifier}@{version}", timeout=90)
        workbench = editor_env is None
        commands = workbench_keys() if workbench else renderer.recording_commands(ready["manifest"])
        for scene in scenes:
            if "command" in scene and scene["command"] not in commands:
                raise ValueError(f"{identifier} does not provide command or view {scene.get('command')}")
        pointer = renderer.DesktopPointer(env, page)
        picker = page.locator(".quick-input-widget").filter(visible=True)

        def in_picker(scene):
            return "expected" in scene and find_label(page, scene["expected"], scope=picker) is not None

        def reveal_picker_label(scene):
            if in_picker(scene):
                return True
            # The VSIX recorder scrolls virtualized Quick Pick lists while a command is pending.
            rows = picker.locator(".quick-input-list").filter(visible=True)
            if rows.count() and (bounds := rows.first.bounding_box(timeout=1000)):
                pointer.move(bounds)
                renderer.run(["xdotool", "click", "5"], env=env)
            return False

        def capture_failure(index, scene, step):
            try:
                step(index, scene)
            except Exception as error:
                editor = editor_state(probe)
                lines = editor.pop("lines", {})
                if source := scene.get("source"):
                    editor["targetLineText"] = lines.get(str(source["line"]))
                context = {"phase": operation, "scene": index + 1, "command": scene.get("command"), "message": str(error),
                           "expected": scene.get("source") or scene.get("expected"), "editor": editor}
                context["target"] = getattr(error, "target", scene.get("expected", ""))
                context["expectedControl"] = getattr(error, "expected_control", None)
                context["clickIndex"] = getattr(error, "click_index", None)
                if source and editor.get("activeFile") == source["file"]:
                    document = renderer.workspace_file(workspace, source["file"])
                    if document.stat().st_size <= 2_000_000:
                        contents = document.read_bytes().decode("utf-8", "replace").splitlines()
                        hits = [n for n, line in enumerate(contents, 1) if source["contains"] in line]
                        if len(hits) == 1:
                            context["sourceLine"] = hits[0]
                packs = inputs / "packs"
                if packs.is_dir():
                    context["hardwarePacks"] = sorted({p.parent.relative_to(packs).as_posix()
                                                       for p in packs.glob("*/*/*/*.pdsc")})
                try:
                    context["frames"] = frame_evidence(page, context["target"])
                except Exception:
                    pass
                try:
                    context["screenshot"] = base64.b64encode(page.screenshot(type="png", timeout=3000)).decode("ascii")
                except Exception:
                    pass
                raise SceneFailure(error, context) from error

        baseline = {}

        def perform(index, scene):
            label = f"scene {index + 1}"
            source = scene.get("source")
            if "file" in scene:
                renderer.open_file(scene["file"], page, pointer, workspace)
            for later, beat in enumerate(scenes):
                if beat.get("verifyFrom") == index + 1:
                    baseline[later] = find_label(page, beat["expected"], control=beat.get("expectedIn")) is not None
            control = scene.get("expectedIn")
            already_visible = "expected" in scene and baseline.get(index, True) and find_label(page, scene["expected"], control=control) is not None
            previous_controls = result_controls(page, scene["expected"]) if already_visible else set()
            if "command" in scene:
                launch_scene(page, pointer, scene["command"], commands, workbench=workbench)
            if "actions" in scene:
                renderer.perform_actions(page, pointer, scene, index)
                return
            if entry := scene.get("input"):
                pointer.click(picker.locator("input[type=text], input:not([type])").filter(visible=True).first)
                renderer.key(env, "ctrl+a")
                query = entry["text"]
                quick_open_source = source and scene["command"] == "workbench.action.quickOpen"
                # Keep file:line relative to the workspace. An absolute path
                # through the renderer temporary directory can yield no hits.
                renderer.type_text(query, env)
                if entry.get("submit"):
                    time.sleep(0.35)  # Allow the picker to filter its items before Enter.
                    if quick_open_source:
                        filename = Path(source["file"]).name
                        row = picker.locator(".quick-input-list .monaco-list-row .label-name").filter(
                            has_text=re.compile("^" + re.escape(filename) + "$"))
                        try:
                            row.first.wait_for(state="visible", timeout=15000)
                        except PlaywrightTimeoutError as exc:
                            raise RuntimeError(f"{label}: source assertion failed for {source['file']}:{source['line']} (Quick Open did not list the file)") from exc
                    renderer.key(env, "Return")
            select = None
            for step, text in enumerate(scene.get("clicks", []), 1):
                key = f"{label} click {step}"
                try:
                    if already_visible and find_label(page, scene["expected"], control=control) is None:
                        already_visible = False
                    if select is not None:
                        options = select.get_by_role("option", name=text, exact=True, include_hidden=True)
                        if not options.count():
                            options = select.get_by_role("option", name=display_variant(text), include_hidden=True)
                        if options.count() > 1:
                            raise RuntimeError("ambiguous option label")
                        if options.count():
                            actual = options.evaluate("o => o.label")
                            check_binding(key, text, actual)
                            renderer.select_option(select, pointer, actual)
                            select = None
                            continue
                        pointer.click(select)
                        renderer.key(env, "Escape")
                    select = None
                    found = find_label(page, text, timeout=15, unique=True)
                    if found is None:
                        raise RuntimeError("no matching visible label")
                    target, actual = found
                    check_binding(key, text, actual)
                    # A native dropdown is opened by select_option once its
                    # unique enabled choice has been resolved on the next step.
                    if step + 1 < len(scene["clicks"]) and target.evaluate("el => el.tagName", timeout=500) == "SELECT":
                        select = target
                    else:
                        pointer.click(target)
                except Exception as exc:
                    error = RuntimeError(f"{label}: could not click {text!r}: {str(exc).splitlines()[0]}")
                    error.target = text
                    error.click_index = step - 1
                    raise error from exc
            deadline = time.monotonic() + 10
            while not source and picker.is_visible() and time.monotonic() < deadline:
                if reveal_picker_label(scene):
                    break
                time.sleep(0.15)
            if already_visible:
                error = RuntimeError(f"{label}: expected text was already visible before the command")
                added = result_controls(page, scene["expected"]) - previous_controls
                if len(added) == 1 and not control:
                    error.expected_control = added.pop()
                raise error
            if source:
                verify_source(probe, scene["command"], source, label)
                return
            found = find_label(page, scene["expected"], viewport=True, timeout=15, control=control)
            if found is None:
                raise RuntimeError(f"{label}: expected visible text {scene['expected']!r}")
            expected, actual = found
            check_binding(f"{label} result", scene["expected"], actual)
            if bounds := expected.bounding_box(timeout=1500):
                pointer.move(bounds)
                renderer.emphasize(page, bounds)

        def finish(index, scene):
            if in_picker(scene):
                renderer.key(env, "Escape")

        if operation == "verify":
            for index, scene in enumerate(scenes):
                capture_failure(index, scene, perform)
                capture_failure(index, scene, finish)
        else:
            opening = renderer.opening_card(scratch, script.get("title") or title, caption, pronunciations)
            renderer.record_scenes(scenes, env, scratch, output,
                                   lambda index, scene: capture_failure(index, scene, perform), opening,
                                   after_capture=lambda index, scene: capture_failure(index, scene, finish),
                                   pronunciations=pronunciations)
        (probe / "finished").touch()
    return bindings


def main():
    if sys.argv[1:] not in (["verify"], ["record"]):
        raise ValueError("expected verify or record")
    operation = sys.argv[1]
    for directory in (Path(os.environ["HOME"]), Path(os.environ["XDG_RUNTIME_DIR"])):
        directory.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory(prefix="demo-workbench-") as temp:
        scratch = Path(temp)
        inputs = scratch / "input"
        inputs.mkdir()
        with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
            renderer.extract_archive(archive, inputs)
        workspace = renderer.workspace_input(inputs, scratch)
        script = json.loads((inputs / "script.json").read_text())
        output = scratch / "demo.webm"
        with os.fdopen(os.dup(sys.stdout.fileno()), "wb") as video:
            os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
            try:
                bindings = record(scratch, inputs, workspace, script, str(output), operation)
            except SceneFailure as failure:
                video.write(b"CMSIS-DEMO-DIAGNOSTIC\n" + json.dumps(failure.context).encode("utf-8"))
                raise RuntimeError(str(failure)) from None
            if operation == "record":
                with output.open("rb") as source:
                    shutil.copyfileobj(source, video)
            else:
                video.write(json.dumps(bindings).encode("utf-8"))


if __name__ == "__main__":
    main()
