# Third-party components

Install dependencies from the lockfile on the target machine. The repository excludes dependency trees, native libraries, vendor CLIs, speech models and ICC profiles.

| Direct npm dependency | Purpose | Declared license |
| --- | --- | --- |
| [@napi-rs/canvas](https://www.npmjs.com/package/@napi-rs/canvas) | Image composition and masks | MIT |
| [ag-psd](https://www.npmjs.com/package/ag-psd) | Layered PSD export | MIT |
| [pngjs](https://www.npmjs.com/package/pngjs) | PNG decoding and encoding | MIT |

The optional MCP bridge uses the dependencies in `mcp/package-lock.json`.

| MCP dependency | Purpose | Declared license |
| --- | --- | --- |
| [@modelcontextprotocol/sdk](https://www.npmjs.com/package/@modelcontextprotocol/sdk) | MCP client and server transports | MIT |
| [zod](https://www.npmjs.com/package/zod) | Tool input validation | MIT |

Python, Blender, and Git are optional external programs for the corresponding local tools. They are installed separately and are not included in the repository or sidebar extension.

See package-lock.json and the installed packages for transitive dependencies, platform binaries and their license texts. Review the licenses and attribution requirements of all bundled components before distributing any binary build.

Model clients are installed and authenticated separately. PDF import can call a separately installed Poppler toolchain. The optional Windows voice installer obtains sherpa-onnx, sounddevice, NumPy and a SenseVoice model separately. Review their licenses and model terms before use or redistribution. No endorsement by a third-party provider is implied.
