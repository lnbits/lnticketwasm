"""Build and validate a runtime-only installable ZIP. No Python enters the package."""
import hashlib
import json
import os
import sys
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

extension = Path(__file__).resolve().parents[2]
root = extension.parents[2]
sys.path.insert(0, str(root))
os.environ["DEBUG"] = "false"
temp = TemporaryDirectory(prefix="lnticket-package-")
os.environ["LNBITS_DATA_FOLDER"] = temp.name
os.environ["LNBITS_DATABASE_URL"] = ""
os.environ["LNBITS_BACKEND_WALLET_CLASS"] = "FakeWallet"
config = json.loads((extension / "config.json").read_text())
module = extension / config["wasm"]["module"]
if not module.is_file():
    raise SystemExit("Build the component before packaging.")
for source in [*(extension / "dev/src").glob("*.js"), extension / "wasm/lnbits-extension.wit"]:
    if source.stat().st_mtime_ns > module.stat().st_mtime_ns:
        raise SystemExit("Sources changed after the component build; run make build first.")
archive = extension / "dist" / f'{config["id"]}-{config["version"]}.zip'
archive.parent.mkdir(exist_ok=True)
with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as output:
    for path in sorted(extension.rglob("*")):
        relative = path.relative_to(extension)
        if not path.is_file() or relative.parts[0] not in {"config.json","README.md","LICENSE","LICENSE.md","static","ui","storage","wasm"}:
            continue
        if path.suffix.lower() in {".py",".pyc",".pyo",".so",".pyd"}:
            raise SystemExit(f"Forbidden file: {path}")
        output.write(path, str(Path(config["id"]) / relative))
from lnbits.core.models.extensions import InstallableExtension
from lnbits.core.wasm_ext.api.permissions import validate_wasm_extension_permissions
from lnbits.core.wasm_ext.wasm.config import parse_wasm_extension_config
from lnbits.core.wasm_ext.wasm.loader import load_wasm_extension
parsed = parse_wasm_extension_config(config["id"], config)
target = SimpleNamespace(id=config["id"],zip_path=archive,meta=None,is_admin_only=False)
validate_wasm_extension_permissions(target, parsed.permissions, parsed)
InstallableExtension.validate_archive(target,config)
with zipfile.ZipFile(archive) as package:
    package.extractall(temp.name)
installed = load_wasm_extension(config["id"], Path(temp.name) / config["id"])
if installed.module_path.read_bytes() != module.read_bytes():
    raise SystemExit("Packaged component differs from the build.")
temp.cleanup()
digest=hashlib.sha256(archive.read_bytes()).hexdigest()
archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n")
print(f"Validated package: {archive} ({archive.stat().st_size} bytes)")
