"""Exercise label resolution in the Demo Creator image, using its offline editor desktop."""
import os
from pathlib import Path
import runpy
import sys
import tempfile

sys.path.insert(0, "/opt/demo")
import renderer

sys.modules["release_renderer"] = renderer
find = runpy.run_path(sys.argv[1])["find_label"]
for variable in ("HOME", "XDG_RUNTIME_DIR"):
    Path(os.environ[variable]).mkdir(mode=0o700, exist_ok=True)
with tempfile.TemporaryDirectory() as temp:
    scratch = Path(temp)
    workspace = scratch / "workspace"
    workspace.mkdir()
    renderer.write_settings(scratch)
    flags = ["--no-sandbox", "--disable-workspace-trust", f"--user-data-dir={scratch / 'profile'}"]
    probe = renderer.configure_probe(scratch, flags, "report", "1.0.0", recording=True)
    (probe / "probe.js").write_text("""
        const vscode = require('vscode');
        exports.run = async () => {
            const panel = vscode.window.createWebviewPanel('reports', 'Reports', vscode.ViewColumn.One, {});
            panel.webview.html = '<button>Export…</button><button>Build (Debug)</button>' +
                '<section id="more"><button>Export</button><button>Build (Release)</button></section>';
            await new Promise(() => {});
        };
    """)
    with renderer.desktop(Path(sys.argv[2]), flags, workspace, scratch) as (_, page):
        assert find(page, "Build (Release)", timeout=20)
        assert find(page, "Export", unique=True)[1] == "Export"
        assert find(page, "Build (Release)", viewport=True)[1] == "Build (Release)"
        assert find(page, "Build (Production)", unique=True) is None
        assert find(page, "Buil", unique=True) is None
        for click in (True, False):
            try:
                find(page, "Build", unique=click)
            except RuntimeError as error:
                assert "ambiguous" in str(error) and "Build (Release)" in str(error)
            else:
                raise AssertionError("an ambiguous qualifier must not select or verify either result")
        report = next(frame for frame in page.frames if frame.locator("#more").count())
        report.locator("#more").evaluate("el => el.hidden = true")
        assert find(page, "Export...", unique=True)[1] == "Export…"
        assert find(page, "Build", viewport=True)[1] == "Build (Debug)"
