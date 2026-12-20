"""Rebuild the local VS Code extension from the current desktop app sources."""
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from xml.etree import ElementTree as ET
from zipfile import ZipFile, ZIP_DEFLATED


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT
EXTENSION = APP / "vscode"
OUT = APP / "modelrelay.vsix"
PACKAGE_NS = "http://schemas.microsoft.com/developer/vsx-schema/2011"
TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types"


def xml(element):
    return ET.tostring(element, encoding="utf-8", xml_declaration=True)


def manifest(package, has_readme):
    document = ET.Element("PackageManifest", Version="2.0.0", xmlns=PACKAGE_NS)
    meta = ET.SubElement(document, "Metadata")
    ET.SubElement(meta, "Identity", Id=package["name"], Publisher=package["publisher"],
                  Version=package["version"], Language="zh-CN")
    ET.SubElement(meta, "DisplayName").text = package["displayName"]
    ET.SubElement(meta, "Description").text = package["description"]
    ET.SubElement(meta, "Categories").text = ",".join(package["categories"])
    properties = ET.SubElement(meta, "Properties")
    ET.SubElement(properties, "Property", Id="Microsoft.VisualStudio.Code.Engine",
                  Value=package["engines"]["vscode"])
    ET.SubElement(properties, "Property", Id="Microsoft.VisualStudio.Code.ExtensionKind", Value="ui")
    target = ET.SubElement(document, "Installation")
    ET.SubElement(target, "InstallationTarget", Id="Microsoft.VisualStudio.Code")
    ET.SubElement(document, "Dependencies")
    assets = ET.SubElement(document, "Assets")
    ET.SubElement(assets, "Asset", Type="Microsoft.VisualStudio.Code.Manifest",
                  Path="extension/package.json", Addressable="true")
    if has_readme:
        ET.SubElement(assets, "Asset", Type="Microsoft.VisualStudio.Services.Content.Details",
                      Path="extension/README.md", Addressable="true")
    return xml(document)


def package_types(paths):
    document = ET.Element("Types", xmlns=TYPES_NS)
    types = {"cjs": "text/javascript", "js": "text/javascript", "mjs": "text/javascript",
             "json": "application/json", "css": "text/css", "html": "text/html",
             "md": "text/markdown", "svg": "image/svg+xml", "vsixmanifest": "text/xml"}
    for suffix in sorted({Path(name).suffix[1:].lower() for name in paths}):
        ET.SubElement(document, "Default", Extension=suffix, ContentType=types.get(suffix, "application/octet-stream"))
    return xml(document)


def main():
    package = json.loads((EXTENSION / "package.json").read_text(encoding="utf-8"))
    files = {"extension/package.json": EXTENSION / "package.json", "extension/extension.cjs": EXTENSION / "extension.cjs"}
    files["extension/desk.svg"] = EXTENSION / "desk.svg"
    if (APP / "README.md").is_file():
        files["extension/README.md"] = APP / "README.md"
    payload = {name: source.read_bytes() for name, source in files.items()}
    payload["extension.vsixmanifest"] = manifest(package, "extension/README.md" in files)
    payload["[Content_Types].xml"] = package_types(payload)
    with NamedTemporaryFile(dir=OUT.parent, prefix=".desk-", suffix=".vsix", delete=False) as temp:
        pending = Path(temp.name)
    try:
        with ZipFile(pending, "w", ZIP_DEFLATED, compresslevel=9) as archive:
            for name, data in payload.items():
                archive.writestr(name, data)
        with ZipFile(pending) as archive:
            assert archive.testzip() is None
            assert set(archive.namelist()) == set(payload)
            for name, data in payload.items():
                assert archive.read(name) == data, name
            ET.fromstring(archive.read("extension.vsixmanifest"))
            ET.fromstring(archive.read("[Content_Types].xml"))
        os.replace(pending, OUT)
    finally:
        pending.unlink(missing_ok=True)
    print(f"{OUT} ({len(payload)} entries, {OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
