"""Read Word body text from a bounded ZIP entry. No extraction or network."""
import sys
import zipfile
from xml.parsers import expat

def reject(*args):
    raise ValueError("unsupported XML declaration")

def main(filename):
    limit = 12 * 1024 * 1024
    with zipfile.ZipFile(filename) as doc:
        member = doc.getinfo("word/document.xml")
        if member.file_size > limit or member.compress_type not in (0, 8):
            raise ValueError("unsupported document")
        with doc.open(member) as stream:
            xml = stream.read(limit + 1)
    if len(xml) > limit:
        raise ValueError("document too large")
    namespaces = ("http://schemas.openxmlformats.org/wordprocessingml/2006/main",
                  "http://purl.oclc.org/ooxml/wordprocessingml/main")
    parts, depth, size = [], 0, 0
    def add(text):
        nonlocal size
        size += len(text)
        if size > 200000:
            raise ValueError("too much text")
        parts.append(text)
    def start(name, attrs):
        nonlocal depth
        ns, _, tag = name.rpartition("|")
        if ns not in namespaces:
            return
        if tag == "t":
            depth += 1
        elif tag in ("br", "cr", "tab"):
            add("\t" if tag == "tab" else "\n")
    def end(name):
        nonlocal depth
        ns, _, tag = name.rpartition("|")
        if ns in namespaces:
            if tag == "t":
                depth -= 1
            if tag == "p":
                add("\n")
    parser = expat.ParserCreate(namespace_separator="|")
    parser.StartDoctypeDeclHandler = reject
    parser.ExternalEntityRefHandler = reject
    parser.StartElementHandler, parser.EndElementHandler = start, end
    parser.CharacterDataHandler = lambda text: add(text) if depth else None
    parser.Parse(xml, True)
    sys.stdout.buffer.write("".join(parts).encode("utf-8"))

if __name__ == "__main__":
    main(sys.argv[1])
