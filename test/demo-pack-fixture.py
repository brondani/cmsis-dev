"""Regression fixture for recording from an installed hardware catalog."""
from pathlib import Path
import runpy
import tempfile


stage = runpy.run_path(str(Path(__file__).resolve().parents[1] / "resources/demo_creator.py"))["stage_hardware_packs"]

with tempfile.TemporaryDirectory() as scratch:
    root = Path(scratch) / "host"
    destination = Path(scratch) / "snapshot"
    for pack, description in {
        "Kit": '<boards><board name="Kit-A"><mountedDevice Dname="Chip1"/></board></boards>',
        "Devices": '<devices><family><device Dname="Chip"><variant Dvariant="Chip1"/></device></family></devices>',
        "Other": '<boards><board name="Kit"/></boards>',
    }.items():
        version = root / "Vendor" / pack / "1.0.0"
        version.mkdir(parents=True)
        (version / f"Vendor.{pack}.pdsc").write_text(f"<package>{description}</package>")
        (version / "asset.txt").write_text(pack)
        (version / ".host-only").write_text("private")
    stage(root, destination, {"scenes": [{"clicks": ["Kit-A (Rev.C)"]}]})
    assert {p.read_text() for p in destination.rglob("asset.txt")} == {"Kit", "Devices"}
    assert not list(destination.rglob(".host-only"))
    assert not (destination / "Vendor/Other").exists()
    empty = Path(scratch) / "empty"
    stage(root, empty, {"scenes": [{"clicks": ["Unknown"]}]})
    assert list(empty.iterdir()) == []
