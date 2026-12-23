# Markdown MathJax Inline Renderer

Offline MathJax 3 math rendering for VS Code's native Markdown editor.

## Features

- **Offline rendering**: Bundles `mathjax-full` locally with no CDN or network required.
- **Inline SVG display**: Renders `$...$` formulas inline when the cursor is outside the formula, and restores raw LaTeX when clicked or focused.
- **Hover preview**: Displays full SVG previews on hover for both inline (`$...$`) and block (`$$...$$`) math.
- **Theme-aware colors**: Automatically matches light, dark, and high-contrast editor themes.
- **Unclosed delimiter isolation**: Prevents an unclosed `$` or `$$` from breaking formulas later in the document.

## Commands

- `MathJax Inline: Toggle Inline Rendering` — Toggle inline SVG rendering on or off.
- `MathJax Inline: Clear Render Cache` — Clear the in-memory SVG cache and decoration pool.

## Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `mdMathjaxInline.enableInlineRender` | `true` | Enable inline SVG rendering in the native Markdown editor. |
| `mdMathjaxInline.enableHoverPreview` | `true` | Enable rendered SVG previews on hover. |
| `mdMathjaxInline.inlineBlockMath` | `false` | Apply inline rendering to single-line `$$...$$` blocks. |
| `mdMathjaxInline.unfoldMode` | `"formula"` | Unfold trigger: `"formula"` unfolds only the active formula; `"line"` unfolds all formulas on the active line. |
| `mdMathjaxInline.scale` | `1.05` | Scale factor for inline rendered SVG formulas. |
| `mdMathjaxInline.hoverScale` | `1.35` | Scale factor for hover preview SVG formulas. |
| `mdMathjaxInline.debounceMs` | `180` | Debounce delay in milliseconds after document edits. |

## Installation

Install from the Visual Studio Code Marketplace, or install a local `.vsix` package:

```powershell
code --install-extension vscode-md-mathjax-inline-0.1.0.vsix
```

## Local Build

```powershell
npm install
npm run typecheck
npm run build
npx @vscode/vsce package --no-dependencies --allow-missing-repository
```

## License

See [LICENSE](./LICENSE). Third-party dependency `mathjax-full` is licensed under the Apache License 2.0.
