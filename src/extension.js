const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const markdownIt = require('markdown-it');
const hljs = require('highlight.js');

let markdownItCheckbox = createMarkdownItCheckboxFallback;
try {
    markdownItCheckbox = require('markdown-it-checkbox');
} catch (_) {
    // Keep the preview bootable even if the packaged extension misses this dependency.
}

const PAGE_BREAK_TAG = '<div style="page-break-before: always;"></div>';
const PAGE_BREAK_STYLE_LINE_REGEX = /^<div\s+style=(?:"|')page-break-(?:before|after):\s*always;?(?:"|')\s*>\s*<\/div>$/i;
const PAGE_BREAK_CLASS_LINE_REGEX = /^<div\s+class=(?:"|')page(?:"|')\s*\/?>\s*(<\/div>)?$/i;
const PAGE_BREAK_REGEX = /\n?<div\s+style=(?:"|')page-break-(?:before|after):\s*always;?(?:"|')\s*>\s*<\/div>\n?/gi;
const PAGE_BREAK_CLASS_REGEX = /\n?<div\s+class=(?:"|')page(?:"|')\s*\/?>\s*(<\/div>)?\n?/gi;

/** @type {vscode.WebviewPanel | undefined} */
let currentPanel = undefined;
/** @type {vscode.TextDocument | undefined} */
let trackedDocument = undefined;
/** @type {vscode.Selection | undefined} */
let trackedSelection = undefined;

const DEFAULT_MARKDOWN_PDF_FONT_SIZE = 14;
const DEFAULT_MARKDOWN_PDF_LINE_HEIGHT_RATIO = 22 / 14;
const MANAGED_TYPOGRAPHY_STYLE_PATH = '.vscode/markdown-pdf.typography.css';

function getWorkspaceRootPath(document) {
    return vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ||
           vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function getConfigUpdateTarget(key, document) {
    const config = vscode.workspace.getConfiguration('markdown-pdf', document?.uri);
    const inspected = config.inspect(key);
    if (inspected?.workspaceFolderValue !== undefined) {
        return vscode.ConfigurationTarget.WorkspaceFolder;
    }
    if (inspected?.workspaceValue !== undefined) {
        return vscode.ConfigurationTarget.Workspace;
    }
    if (inspected?.globalValue !== undefined) {
        return vscode.ConfigurationTarget.Global;
    }

    if (document && vscode.workspace.getWorkspaceFolder(document.uri)) {
        return vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 1
            ? vscode.ConfigurationTarget.WorkspaceFolder
            : vscode.ConfigurationTarget.Workspace;
    }

    return vscode.ConfigurationTarget.Global;
}

function getDefaultTypography() {
    return {
        fontSizePx: DEFAULT_MARKDOWN_PDF_FONT_SIZE,
        lineHeightRatio: DEFAULT_MARKDOWN_PDF_LINE_HEIGHT_RATIO,
    };
}

function normalizeTypography(fontSizePx, lineHeightRatio) {
    const safeFontSize = Number.isFinite(fontSizePx) && fontSizePx > 0
        ? Number(fontSizePx.toFixed(2))
        : DEFAULT_MARKDOWN_PDF_FONT_SIZE;
    const safeLineHeightRatio = Number.isFinite(lineHeightRatio) && lineHeightRatio > 0
        ? Number(lineHeightRatio.toFixed(3))
        : DEFAULT_MARKDOWN_PDF_LINE_HEIGHT_RATIO;

    return {
        fontSizePx: safeFontSize,
        lineHeightRatio: safeLineHeightRatio,
    };
}

function formatCssNumber(value, fractionDigits = 3) {
    return Number(value.toFixed(fractionDigits)).toString();
}

function toComparablePath(filePath) {
    return path.resolve(filePath).replace(/\\/g, '/').toLowerCase();
}

function parseFontSizePx(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) && value > 0 ? value : undefined;
    }

    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!text) {
        return undefined;
    }

    const numeric = parseFloat(text);
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return undefined;
    }

    if (text.endsWith('px') || /^-?\d*\.?\d+$/.test(text)) {
        return numeric;
    }
    if (text.endsWith('pt')) {
        return numeric * 96 / 72;
    }

    return undefined;
}

function parseLineHeightRatio(value, fontSizePx) {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!text || text === 'normal') {
        return undefined;
    }

    const numeric = parseFloat(text);
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return undefined;
    }

    if (/^-?\d*\.?\d+$/.test(text)) {
        return numeric;
    }
    if (text.endsWith('%')) {
        return numeric / 100;
    }
    if (text.endsWith('em')) {
        return numeric;
    }
    if (text.endsWith('px')) {
        return numeric / fontSizePx;
    }
    if (text.endsWith('pt')) {
        return (numeric * 96 / 72) / fontSizePx;
    }

    return undefined;
}

function selectorTargetsBody(selector) {
    return /(^|[\s>+~])body(?=$|[\s>+~.#:\[])/i.test(selector.trim());
}

function parseTypographyFromCss(cssText, currentTypography) {
    let typography = normalizeTypography(
        currentTypography?.fontSizePx,
        currentTypography?.lineHeightRatio
    );
    const cleanCss = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
    const ruleRegex = /([^{}]+)\{([^{}]*)\}/g;
    let match;

    while ((match = ruleRegex.exec(cleanCss)) !== null) {
        const selectors = match[1]
            .split(',')
            .map(selector => selector.trim())
            .filter(Boolean);
        if (!selectors.some(selectorTargetsBody)) {
            continue;
        }

        let fontSizeValue;
        let lineHeightValue;
        match[2].split(';').forEach(declaration => {
            const separatorIndex = declaration.indexOf(':');
            if (separatorIndex === -1) {
                return;
            }
            const propertyName = declaration.slice(0, separatorIndex).trim().toLowerCase();
            const propertyValue = declaration.slice(separatorIndex + 1).trim();
            if (propertyName === 'font-size') {
                fontSizeValue = propertyValue;
            } else if (propertyName === 'line-height') {
                lineHeightValue = propertyValue;
            }
        });

        const nextFontSize = parseFontSizePx(fontSizeValue) || typography.fontSizePx;
        const nextLineHeightRatio = parseLineHeightRatio(lineHeightValue, nextFontSize) || typography.lineHeightRatio;
        typography = normalizeTypography(nextFontSize, nextLineHeightRatio);
    }

    return typography;
}

function resolveTypographyFromStylePaths(stylePaths) {
    let typography = getDefaultTypography();

    for (const stylePath of stylePaths || []) {
        try {
            typography = parseTypographyFromCss(
                fs.readFileSync(stylePath, 'utf8'),
                typography
            );
        } catch (_) {
            // Ignore unreadable custom style files.
        }
    }

    return normalizeTypography(typography.fontSizePx, typography.lineHeightRatio);
}

function getManagedTypographyStyleInfo(document) {
    const workspaceRoot = getWorkspaceRootPath(document);
    if (workspaceRoot) {
        return {
            reference: MANAGED_TYPOGRAPHY_STYLE_PATH,
            absolutePath: path.join(workspaceRoot, MANAGED_TYPOGRAPHY_STYLE_PATH),
        };
    }

    const absolutePath = path.join(path.dirname(document.fileName), 'markdown-pdf.typography.css');
    return {
        reference: absolutePath,
        absolutePath,
    };
}

async function ensureManagedTypographyStyleRegistered(document) {
    const config = vscode.workspace.getConfiguration('markdown-pdf', document.uri);
    const currentStyles = Array.isArray(config.get('styles', []))
        ? config.get('styles', [])
        : [];
    const managedStyle = getManagedTypographyStyleInfo(document);
    const nextStyles = [];

    for (const styleEntry of currentStyles) {
        const normalizedEntry = typeof styleEntry === 'string' ? styleEntry.trim() : '';
        let resolvedPath;
        try {
            resolvedPath = normalizedEntry ? resolveResourcePath(normalizedEntry, document) : undefined;
        } catch (_) {
            resolvedPath = undefined;
        }

        const isManagedEntry = normalizedEntry === managedStyle.reference
            || (resolvedPath && toComparablePath(resolvedPath) === toComparablePath(managedStyle.absolutePath));
        if (!isManagedEntry) {
            nextStyles.push(styleEntry);
        }
    }

    nextStyles.push(managedStyle.reference);

    const shouldUpdate = nextStyles.length !== currentStyles.length
        || nextStyles.some((value, index) => value !== currentStyles[index]);
    if (shouldUpdate) {
        await config.update(
            'styles',
            nextStyles,
            getConfigUpdateTarget('styles', document)
        );
    }

    return managedStyle;
}

async function writeManagedTypographyStyle(document, typography) {
    const managedStyle = await ensureManagedTypographyStyleRegistered(document);
    const normalized = normalizeTypography(
        Number(typography?.fontSizePx),
        Number(typography?.lineHeightRatio)
    );
    fs.mkdirSync(path.dirname(managedStyle.absolutePath), { recursive: true });

    const cssText = [
        '/* Managed by markdown-a4-preview / markdown-a4-preview が管理 */',
        'body {',
        `    font-size: ${formatCssNumber(normalized.fontSizePx, 2)}px;`,
        `    line-height: ${formatCssNumber(normalized.lineHeightRatio)};`,
        '}',
        ''
    ].join('\n');

    fs.writeFileSync(managedStyle.absolutePath, cssText, 'utf8');
    return {
        ...managedStyle,
        typography: normalized,
    };
}

function splitResourceReference(reference) {
    const match = String(reference).match(/^([^?#]*)([?#].*)?$/);
    return {
        pathPart: match?.[1] || '',
        suffix: match?.[2] || '',
    };
}

function isExternalResource(reference) {
    if (path.isAbsolute(reference)) {
        return false;
    }
    return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference);
}

function resolveResourcePath(reference, document) {
    if (!reference) return undefined;
    const { pathPart } = splitResourceReference(reference);
    if (!pathPart) return undefined;

    if (pathPart.startsWith('file://')) {
        return vscode.Uri.parse(pathPart).fsPath;
    }

    if (path.isAbsolute(pathPart)) {
        return pathPart;
    }

    const workspaceRoot = getWorkspaceRootPath(document);
    if (/^[\\/]/.test(pathPart) && workspaceRoot) {
        return path.join(workspaceRoot, pathPart.replace(/^[\\/]+/, ''));
    }

    const docDir = path.dirname(document.fileName);
    const documentRelativePath = path.resolve(docDir, pathPart);
    if (fs.existsSync(documentRelativePath)) {
        return documentRelativePath;
    }

    if (workspaceRoot) {
        const workspaceRelativePath = path.resolve(workspaceRoot, pathPart);
        if (fs.existsSync(workspaceRelativePath)) {
            return workspaceRelativePath;
        }
    }

    return documentRelativePath;
}

function toWebviewResourceReference(reference, document, webview) {
    if (!reference) return reference;
    const { pathPart, suffix } = splitResourceReference(reference);
    if (!pathPart || isExternalResource(pathPart)) {
        return reference;
    }

    try {
        const resolvedPath = resolveResourcePath(pathPart, document);
        if (!resolvedPath || !fs.existsSync(resolvedPath)) {
            return reference;
        }
        return `${webview.asWebviewUri(vscode.Uri.file(resolvedPath)).toString()}${suffix}`;
    } catch (_) {
        return reference;
    }
}

function rewriteHtmlResourcePaths(html, document, webview) {
    return html.replace(
        /(<(?:img|source|video|audio)\b[^>]*?\s(?:src|poster)=["'])([^"']+)(["'])/gi,
        (match, prefix, resourcePath, suffix) => {
            const rewritten = toWebviewResourceReference(resourcePath, document, webview);
            return `${prefix}${rewritten}${suffix}`;
        }
    );
}

function resolveCustomStylePaths(document, styleEntries) {
    const resolvedPaths = [];
    for (const styleEntry of styleEntries || []) {
        try {
            const resolvedPath = resolveResourcePath(styleEntry, document);
            if (resolvedPath && fs.existsSync(resolvedPath)) {
                resolvedPaths.push(resolvedPath);
            }
        } catch (_) {
            // Ignore unreadable custom style entries.
        }
    }
    return resolvedPaths;
}

function resolveMarkdownStylePaths(document) {
    const config = vscode.workspace.getConfiguration('markdown', document?.uri);
    return resolveCustomStylePaths(document, config.get('styles', []));
}

function resolveHighlightStylePath(context, styleEntry) {
    const normalized = typeof styleEntry === 'string' ? styleEntry.trim() : '';
    const fileName = normalized
        ? (normalized.endsWith('.css') ? normalized : `${normalized}.css`)
        : 'tomorrow.css';

    const bundledHighlightStyle = path.join(context.extensionPath, 'node_modules', 'highlight.js', 'styles', fileName);
    if (fs.existsSync(bundledHighlightStyle)) {
        return bundledHighlightStyle;
    }

    const mediaFallback = path.join(context.extensionPath, 'media', 'tomorrow.css');
    if (fs.existsSync(mediaFallback)) {
        return mediaFallback;
    }

    return undefined;
}

function resolveCssResourcePath(reference, cssFilePath, document) {
    if (!reference) {
        return undefined;
    }

    const { pathPart } = splitResourceReference(reference);
    if (!pathPart || isExternalResource(pathPart)) {
        return undefined;
    }

    if (pathPart.startsWith('file://')) {
        return vscode.Uri.parse(pathPart).fsPath;
    }

    if (path.isAbsolute(pathPart)) {
        return pathPart;
    }

    const cssRelativePath = path.resolve(path.dirname(cssFilePath), pathPart);
    if (fs.existsSync(cssRelativePath)) {
        return cssRelativePath;
    }

    return resolveResourcePath(reference, document);
}

function rewriteCssUrls(cssText, cssFilePath, document, webview) {
    return String(cssText || '').replace(/url\(([^)]+)\)/gi, (match, rawReference) => {
        const reference = String(rawReference || '').trim().replace(/^["']|["']$/g, '');
        if (!reference || /^(?:data:|https?:|file:|\/\/|#)/i.test(reference)) {
            return match;
        }

        try {
            const resolvedPath = resolveCssResourcePath(reference, cssFilePath, document);
            if (!resolvedPath || !fs.existsSync(resolvedPath)) {
                return match;
            }
            const resourceUri = webview.asWebviewUri(vscode.Uri.file(resolvedPath)).toString();
            return `url("${resourceUri}")`;
        } catch (_) {
            return match;
        }
    });
}

function scopeCssForPreview(cssText, scopeSelector) {
    return String(cssText || '')
        .replace(/(^|[\s,{>+~])html(?=($|[\s,{>+~.#:\[]))/gm, `$1${scopeSelector}`)
        .replace(/(^|[\s,{>+~])body(?=($|[\s,{>+~.#:\[]))/gm, `$1${scopeSelector}`)
        .replace(/(^|[\s,{>+~]):root(?=($|[\s,{>+~.#:\[]))/gm, `$1${scopeSelector}`);
}

function buildScopedStyleTag(stylePath, document, webview, scopeSelector) {
    try {
        const cssText = fs.readFileSync(stylePath, 'utf8');
        const scopedCss = scopeCssForPreview(
            rewriteCssUrls(cssText, stylePath, document, webview),
            scopeSelector
        ).replace(/<\/style/gi, '<\\/style');
        return `<style data-source="${path.basename(stylePath)}">\n${scopedCss}\n</style>`;
    } catch (_) {
        return '';
    }
}

function getLocalResourceRoots(context, document, extraFilePaths = []) {
    const roots = new Map();
    const addRoot = (targetPath) => {
        if (!targetPath) return;
        const directory = fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
            ? targetPath
            : path.dirname(targetPath);
        roots.set(directory.toLowerCase(), vscode.Uri.file(directory));
    };

    addRoot(path.join(context.extensionPath, 'media'));
    addRoot(path.dirname(document.fileName));
    for (const folder of vscode.workspace.workspaceFolders || []) {
        addRoot(folder.uri.fsPath);
    }
    for (const extraFilePath of extraFilePaths) {
        addRoot(extraFilePath);
    }

    return Array.from(roots.values());
}

function getBlockSourceLines(md, markdownText) {
    return md.parse(markdownText, {}).flatMap(token => {
        if (token.level !== 0 || !token.map) {
            return [];
        }
        if (token.type.endsWith('_open')) {
            return [token.map[0]];
        }
        if (['fence', 'code_block', 'html_block', 'hr'].includes(token.type)) {
            return [token.map[0]];
        }
        return [];
    });
}

function createMarkdownItCheckboxFallback(md) {
    const arrayReplaceAt = md.utils.arrayReplaceAt;
    const pattern = /\[(X|\s|_|\-)\]\s(.*)/i;
    let lastId = 0;

    const createTokens = (Token, checked, label) => {
        const id = `checkbox${lastId++}`;
        const inputToken = new Token('checkbox_input', 'input', 0);
        inputToken.attrs = [['type', 'checkbox'], ['id', id]];
        if (checked) {
            inputToken.attrs.push(['checked', 'true']);
        }

        const labelOpenToken = new Token('label_open', 'label', 1);
        labelOpenToken.attrs = [['for', id]];

        const textToken = new Token('text', '', 0);
        textToken.content = label;

        return [
            inputToken,
            labelOpenToken,
            textToken,
            new Token('label_close', 'label', -1),
        ];
    };

    md.core.ruler.push('checkbox', state => {
        for (const blockToken of state.tokens) {
            if (blockToken.type !== 'inline' || !blockToken.children) {
                continue;
            }

            let tokens = blockToken.children;
            for (let i = tokens.length - 1; i >= 0; i--) {
                const token = tokens[i];
                if (token.type !== 'text') {
                    continue;
                }

                const matches = token.content.match(pattern);
                if (!matches) {
                    continue;
                }

                const checked = /^[xX]$/.test(matches[1]);
                tokens = arrayReplaceAt(tokens, i, createTokens(state.Token, checked, matches[2]));
                blockToken.children = tokens;
            }
        }
    });
}

function getActiveOrTrackedMarkdownEditor() {
    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor?.document.languageId === 'markdown') {
        trackedDocument = activeEditor.document;
        trackedSelection = activeEditor.selection;
        return activeEditor;
    }

    const trackedEditor = vscode.window.visibleTextEditors.find(editor =>
        trackedDocument &&
        editor.document === trackedDocument &&
        editor.document.languageId === 'markdown'
    );

    if (trackedEditor) {
        trackedSelection = trackedEditor.selection;
    }

    return trackedEditor;
}

function getTrackedMarkdownDocument() {
    const editor = getActiveOrTrackedMarkdownEditor();
    if (editor) {
        return editor.document;
    }

    if (trackedDocument?.languageId === 'markdown') {
        return trackedDocument;
    }

    return undefined;
}

function getTrackedCursorLine() {
    const editor = getActiveOrTrackedMarkdownEditor();
    if (editor) {
        return editor.selection.active.line;
    }

    return trackedSelection?.active.line ?? 0;
}

function getTrackedSelectionInfo() {
    const editor = getActiveOrTrackedMarkdownEditor();
    const selection = (currentPanel && trackedSelection)
        ? trackedSelection
        : (editor?.selection ?? trackedSelection);

    if (!selection) {
        return {
            anchorLine: -1,
            activeLine: -1,
            startLine: -1,
            endLine: -1,
            isEmpty: true
        };
    }

    return {
        anchorLine: selection.anchor.line,
        activeLine: selection.active.line,
        startLine: Math.min(selection.anchor.line, selection.active.line),
        endLine: Math.max(selection.anchor.line, selection.active.line),
        isEmpty: selection.isEmpty
    };
}

async function resolveMarkdownDocument(uri) {
    if (uri?.fsPath) {
        const document = await vscode.workspace.openTextDocument(uri);
        if (document.languageId === 'markdown') {
            trackedDocument = document;
            return document;
        }
        return undefined;
    }

    return getTrackedMarkdownDocument();
}

async function saveMarkdownDocument(uri) {
    const document = await resolveMarkdownDocument(uri);
    if (!document) {
        vscode.window.showWarningMessage('Markdownファイルを開いてください');
        return false;
    }

    const saved = await document.save();
    if (!saved) {
        vscode.window.showWarningMessage('Markdownの保存に失敗しました');
    }
    return saved;
}

function getMarkdownPdfExtension() {
    return vscode.extensions.getExtension('yzane.markdown-pdf');
}

async function ensureMarkdownPdfAvailable() {
    let extension = getMarkdownPdfExtension();
    if (extension) {
        return extension;
    }

    const action = await vscode.window.showWarningMessage(
        'PDFエクスポートには Markdown PDF 拡張が必要です。',
        'インストール',
        'キャンセル'
    );
    if (action !== 'インストール') {
        return undefined;
    }

    try {
        await vscode.commands.executeCommand('workbench.extensions.installExtension', 'yzane.markdown-pdf');
    } catch (_) {
        try {
            await vscode.commands.executeCommand('extension.open', 'yzane.markdown-pdf');
        } catch (_) {
            await vscode.commands.executeCommand('workbench.extensions.search', '@id:yzane.markdown-pdf');
        }
    }

    extension = getMarkdownPdfExtension();
    if (!extension) {
        vscode.window.showInformationMessage('Markdown PDF のインストール後に、もう一度 PDF エクスポートを実行してください。');
        return undefined;
    }

    return extension;
}

async function exportMarkdownDocumentToPdf(uri) {
    const extension = await ensureMarkdownPdfAvailable();
    if (!extension) {
        return false;
    }

    const document = await resolveMarkdownDocument(uri);
    if (!document) {
        vscode.window.showWarningMessage('Markdownファイルを開いてください');
        return false;
    }

    if (!await document.save()) {
        vscode.window.showWarningMessage('Markdownを保存できなかったため、PDFエクスポートを中止しました');
        return false;
    }

    if (!extension.isActive) {
        try {
            await extension.activate();
        } catch (_) {
            // The export command below will surface any remaining activation issue.
        }
    }

    const editor = await vscode.window.showTextDocument(document, {
        viewColumn: vscode.ViewColumn.One,
        preserveFocus: false,
        preview: false
    });
    trackedDocument = document;
    trackedSelection = editor.selection;
    await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');

    if (!vscode.window.activeTextEditor || vscode.window.activeTextEditor.document !== document) {
        await vscode.window.showTextDocument(document, {
            viewColumn: editor.viewColumn,
            preserveFocus: false,
            preview: false
        });
    }

    await new Promise(resolve => setTimeout(resolve, 50));
    if (!vscode.window.activeTextEditor || vscode.window.activeTextEditor.document !== document) {
        vscode.window.showWarningMessage('PDF出力の前にMarkdownエディタへフォーカスを戻せませんでした');
        return false;
    }

    await vscode.commands.executeCommand('extension.markdown-pdf.pdf');
    return true;
}

function findNearestPageBreakLine(lines, cursorLine) {
    let nearestLine = -1;
    let nearestDist = Infinity;

    for (let i = 0; i < lines.length; i++) {
        if (!isPageBreakLine(lines[i])) {
            continue;
        }

        const dist = Math.abs(i - cursorLine);
        if (dist < nearestDist) {
            nearestDist = dist;
            nearestLine = i;
        }
    }

    return nearestLine;
}

function getPageBreakDeleteRange(lines, targetLine) {
    let startLine = targetLine;
    let endLine = targetLine;

    if (startLine > 0 && lines[startLine - 1].trim() === '') {
        startLine--;
    }
    if (endLine < lines.length - 1 && lines[endLine + 1].trim() === '') {
        endLine++;
    }

    return new vscode.Range(
        new vscode.Position(startLine, 0),
        new vscode.Position(endLine + 1, 0)
    );
}

async function insertPageBreakAtLine(document, line) {
    const edit = new vscode.WorkspaceEdit();
    const insertLine = Math.max(0, Math.min(line, document.lineCount));
    edit.insert(document.uri, new vscode.Position(insertLine, 0), createPageBreakSnippet(insertLine));
    return vscode.workspace.applyEdit(edit);
}

async function removePageBreakAtLine(document, targetLine) {
    const lines = document.getText().split('\n');
    if (targetLine < 0 || targetLine >= lines.length || !isPageBreakLine(lines[targetLine])) {
        return false;
    }

    const edit = new vscode.WorkspaceEdit();
    edit.delete(document.uri, getPageBreakDeleteRange(lines, targetLine));
    return vscode.workspace.applyEdit(edit);
}

function getExplicitPageBreakLines(lines) {
    const pageBreakLines = [];
    lines.forEach((line, index) => {
        if (isPageBreakLine(line)) {
            pageBreakLines.push(index);
        }
    });
    return pageBreakLines;
}

async function removePageBreakWithFallback(document, options = {}) {
    const lines = document.getText().split('\n');
    const explicitBreakLines = getExplicitPageBreakLines(lines);

    if (Number.isInteger(options.line) && explicitBreakLines.includes(options.line)) {
        return {
            removed: await removePageBreakAtLine(document, options.line),
            line: options.line,
        };
    }

    if (Number.isInteger(options.ordinal) && options.ordinal >= 0 && options.ordinal < explicitBreakLines.length) {
        const ordinalLine = explicitBreakLines[options.ordinal];
        return {
            removed: await removePageBreakAtLine(document, ordinalLine),
            line: ordinalLine,
        };
    }

    const hintCandidates = [options.hintLine, options.line]
        .filter(value => Number.isInteger(value) && value >= 0);
    for (const hintLine of hintCandidates) {
        const nearestLine = explicitBreakLines.reduce((nearest, currentLine) => {
            if (nearest < 0) {
                return currentLine;
            }
            return Math.abs(currentLine - hintLine) < Math.abs(nearest - hintLine)
                ? currentLine
                : nearest;
        }, -1);
        if (nearestLine >= 0) {
            return {
                removed: await removePageBreakAtLine(document, nearestLine),
                line: nearestLine,
            };
        }
    }

    return {
        removed: false,
        line: -1,
    };
}

async function removeAllPageBreaksFromDocument(document) {
    const text = document.getText();
    let newText = text.replace(PAGE_BREAK_REGEX, '\n');
    newText = newText.replace(PAGE_BREAK_CLASS_REGEX, '\n');
    newText = newText.replace(/\n{3,}/g, '\n\n');

    const fullRange = new vscode.Range(
        document.positionAt(0),
        document.positionAt(text.length)
    );

    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, fullRange, newText);
    return {
        applied: await vscode.workspace.applyEdit(edit),
        count: (text.match(PAGE_BREAK_REGEX) || []).length +
            (text.match(PAGE_BREAK_CLASS_REGEX) || []).length,
    };
}

function activate(context) {
    context.subscriptions.push(
        vscode.window.onDidChangeTextEditorSelection(e => {
            if (e.textEditor.document.languageId !== 'markdown') {
                return;
            }

            if (currentPanel && trackedDocument && e.textEditor.document !== trackedDocument) {
                return;
            }

            trackedDocument = e.textEditor.document;
            trackedSelection = e.selections[0] || e.textEditor.selection;

            if (currentPanel) {
                currentPanel.webview.postMessage({
                    command: 'updateEditorSelection',
                    selection: getTrackedSelectionInfo()
                });
            }
        })
    );

    // Open A4 Preview
    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.open', (uri) => {
            if (uri && uri.fsPath) {
                // Called from explorer context menu
                vscode.workspace.openTextDocument(uri).then(doc => {
                    vscode.window.showTextDocument(doc, vscode.ViewColumn.One).then(editor => {
                        openPreview(context, editor);
                    });
                });
            } else {
                const editor = vscode.window.activeTextEditor;
                if (!editor || editor.document.languageId !== 'markdown') {
                    vscode.window.showWarningMessage('Markdownファイルを開いてください');
                    return;
                }
                openPreview(context, editor);
            }
        })
    );

    // Insert page break at cursor
    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.insertPageBreak', async () => {
            const document = getTrackedMarkdownDocument();
            if (!document) return;

            const insertLine = Math.min(getTrackedCursorLine() + 1, document.lineCount);
            const inserted = await insertPageBreakAtLine(document, insertLine);
            if (inserted && currentPanel) {
                updatePreview(currentPanel, document, context);
            }
        })
    );

    // Remove nearest page break
    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.removePageBreak', async () => {
            const document = getTrackedMarkdownDocument();
            if (!document) return;

            const lines = document.getText().split('\n');
            const nearestLine = findNearestPageBreakLine(lines, getTrackedCursorLine());
            if (nearestLine === -1) {
                vscode.window.showInformationMessage('改ページが見つかりません');
                return;
            }

            const removed = await removePageBreakAtLine(document, nearestLine);
            if (removed && currentPanel) {
                updatePreview(currentPanel, document, context);
            }
        })
    );

    // Remove all page breaks
    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.removeAllPageBreaks', async () => {
            const document = getTrackedMarkdownDocument();
            if (!document) return;

            const result = await removeAllPageBreaksFromDocument(document);
            if (result.applied) {
                if (currentPanel) {
                    updatePreview(currentPanel, document, context);
                }
                vscode.window.showInformationMessage(`${result.count}件の改ページを削除しました`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.saveMarkdown', async (uri) => {
            await saveMarkdownDocument(uri);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('markdownA4Preview.exportPdf', async (uri) => {
            await exportMarkdownDocumentToPdf(uri);
        })
    );
}

function isPageBreakLine(line) {
    const trimmed = line.trim();
    return PAGE_BREAK_STYLE_LINE_REGEX.test(trimmed) ||
           PAGE_BREAK_CLASS_LINE_REGEX.test(trimmed);
}

function createPageBreakSnippet(lineNumber) {
    return lineNumber > 0 ? `\n${PAGE_BREAK_TAG}\n\n` : `${PAGE_BREAK_TAG}\n\n`;
}

function openPreview(context, editor) {
    const column = vscode.ViewColumn.Beside;
    trackedDocument = editor.document;
    trackedSelection = editor.selection;

    if (currentPanel) {
        currentPanel.reveal(column);
        updatePreview(currentPanel, editor.document, context);
        return;
    }

    currentPanel = vscode.window.createWebviewPanel(
        'markdownA4Preview',
        'A4 Preview',
        column,
        {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: getLocalResourceRoots(context, editor.document)
        }
    );

    updatePreview(currentPanel, editor.document, context);

    // Debounced update for realtime sync
    let updateTimer;
    const debouncedUpdate = (doc) => {
        clearTimeout(updateTimer);
        updateTimer = setTimeout(() => {
            if (currentPanel) updatePreview(currentPanel, doc, context);
        }, 300);
    };

    const changeDisposable = vscode.workspace.onDidChangeTextDocument(e => {
        if (currentPanel && e.document === trackedDocument) {
            debouncedUpdate(e.document);
        }
    });

    const editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(e => {
        if (currentPanel && e && e.document.languageId === 'markdown') {
            trackedDocument = e.document;
            trackedSelection = e.selection;
            updatePreview(currentPanel, e.document, context);
            currentPanel.title = `A4 Preview: ${path.basename(e.document.fileName)}`;
        }
    });

    const configChangeDisposable = vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('markdown-pdf') && currentPanel && trackedDocument) {
            updatePreview(currentPanel, trackedDocument, context);
        }
    });

    // Handle messages from webview
    currentPanel.webview.onDidReceiveMessage(
        message => handleWebviewMessage(message, context),
        undefined,
        context.subscriptions
    );

    currentPanel.onDidDispose(() => {
        currentPanel = undefined;
        trackedDocument = undefined;
        clearTimeout(updateTimer);
        changeDisposable.dispose();
        editorChangeDisposable.dispose();
        configChangeDisposable.dispose();
    }, null, context.subscriptions);

    currentPanel.title = `A4 Preview: ${path.basename(editor.document.fileName)}`;
}

function getMarkdownPdfConfig(document) {
    const config = vscode.workspace.getConfiguration('markdown-pdf', document?.uri);
    return {
        marginTop: config.get('margin.top', '1.5cm'),
        marginBottom: config.get('margin.bottom', '1cm'),
        marginLeft: config.get('margin.left', '1cm'),
        marginRight: config.get('margin.right', '1cm'),
        scale: config.get('scale', 1),
        format: config.get('format', 'A4'),
        orientation: config.get('orientation', 'portrait'),
        headerTemplate: config.get('headerTemplate', ''),
        footerTemplate: config.get('footerTemplate', ''),
        printBackground: config.get('printBackground', true),
        styles: config.get('styles', []),
        includeDefaultStyles: config.get('includeDefaultStyles', true),
        highlight: config.get('highlight', true),
        highlightStyle: config.get('highlightStyle', ''),
        breaks: config.get('breaks', false),
    };
}

async function handleWebviewMessage(message, context) {
    if (message.command === 'updateSetting') {
        const document = trackedDocument || vscode.window.activeTextEditor?.document;
        const config = vscode.workspace.getConfiguration('markdown-pdf', document?.uri);
        try {
            await config.update(
                message.key,
                message.value,
                getConfigUpdateTarget(message.key, document)
            );
        } catch (err) {
            vscode.window.showErrorMessage(`設定の保存に失敗: ${err.message}`);
        }
    } else if (message.command === 'updateTypography') {
        const document = getTrackedMarkdownDocument();
        if (!document) return;

        try {
            await writeManagedTypographyStyle(document, {
                fontSizePx: message.fontSizePx,
                lineHeightRatio: message.lineHeightRatio,
            });
            if (currentPanel) {
                updatePreview(currentPanel, document, context);
            }
        } catch (err) {
            vscode.window.showErrorMessage(`markdown-pdf 用 CSS の保存に失敗: ${err.message}`);
        }
    } else if (message.command === 'insertPageBreak') {
        // Insert page break from webview
        const line = message.insertLine ?? message.afterLine;
        if (line === -1) {
            // From toolbar: use VSCode command (at cursor)
            vscode.commands.executeCommand('markdownA4Preview.insertPageBreak');
            return;
        }
        const document = getTrackedMarkdownDocument();
        if (!document) return;

        if (typeof line === 'number' && line >= 0) {
            const inserted = await insertPageBreakAtLine(document, line);
            if (inserted && currentPanel) {
                updatePreview(currentPanel, document, context);
            }
        }
    } else if (message.command === 'removePageBreak') {
        const document = getTrackedMarkdownDocument();
        if (!document) return;

        const targetLine = message.line;
        if (targetLine === -1) {
            // From toolbar: use the VSCode command (nearest to cursor)
            vscode.commands.executeCommand('markdownA4Preview.removePageBreak');
            return;
        }

        const result = await removePageBreakWithFallback(document, {
            line: targetLine,
            ordinal: Number.isInteger(message.ordinal) ? message.ordinal : undefined,
            hintLine: Number.isInteger(message.hintLine) ? message.hintLine : undefined,
        });
        if (result.removed) {
            if (currentPanel) {
                updatePreview(currentPanel, document, context);
            }
        } else {
            vscode.window.showInformationMessage('改ページの削除対象が見つかりませんでした');
        }
    } else if (message.command === 'removeAllPageBreaks') {
        vscode.commands.executeCommand('markdownA4Preview.removeAllPageBreaks');
    } else if (message.command === 'saveMarkdown') {
        vscode.commands.executeCommand('markdownA4Preview.saveMarkdown');
    } else if (message.command === 'exportPdf') {
        vscode.commands.executeCommand('markdownA4Preview.exportPdf');
    }
}

function updatePreview(panel, document, context) {
    const pdfConfig = getMarkdownPdfConfig(document);
    const markdownText = document.getText();
    const fileName = path.basename(document.fileName, '.md');

    const md = markdownIt({
        html: true,
        breaks: pdfConfig.breaks,
        linkify: true,
        highlight: function (str, lang) {
            if (!pdfConfig.highlight) {
                return '';
            }
            if (lang && hljs.getLanguage(lang)) {
                try {
                    return hljs.highlight(str, { language: lang }).value;
                } catch (_) { }
            }
            return '';
        }
    });
    // Match vscode-markdown-pdf task list rendering so preview stays close to exported PDF.
    md.use(markdownItCheckbox);

    const markdownStylePaths = resolveMarkdownStylePaths(document);
    const customStylePaths = resolveCustomStylePaths(document, pdfConfig.styles);
    const bundledMarkdownStylePath = path.join(context.extensionPath, 'media', 'markdown.css');
    const bundledPdfStylePath = path.join(context.extensionPath, 'media', 'markdown-pdf.css');
    const highlightStylePath = pdfConfig.highlight
        ? resolveHighlightStylePath(context, pdfConfig.highlightStyle)
        : undefined;
    const previewStylePaths = [
        ...(pdfConfig.includeDefaultStyles && fs.existsSync(bundledMarkdownStylePath) ? [bundledMarkdownStylePath] : []),
        ...markdownStylePaths,
        ...(highlightStylePath ? [highlightStylePath] : []),
        ...(pdfConfig.includeDefaultStyles && fs.existsSync(bundledPdfStylePath) ? [bundledPdfStylePath] : []),
        ...customStylePaths
    ];
    const renderedStyleTags = previewStylePaths
        .map(stylePath => buildScopedStyleTag(stylePath, document, panel.webview, '.mdpdf-root'))
        .filter(Boolean)
        .join('\n    ');
    const initialTypography = resolveTypographyFromStylePaths(previewStylePaths);
    panel.webview.options = {
        enableScripts: true,
        localResourceRoots: getLocalResourceRoots(
            context,
            document,
            previewStylePaths
        ),
    };

    const htmlBody = rewriteHtmlResourcePaths(md.render(markdownText), document, panel.webview);
    const blockSourceLines = getBlockSourceLines(md, markdownText);

    // Build source line map for page-break insertion
    const lines = markdownText.split('\n');
    const pageBreakLines = [];
    lines.forEach((line, i) => {
        if (isPageBreakLine(line)) {
            pageBreakLines.push(i);
        }
    });

    const today = new Date().toISOString().split('T')[0];
    const extensionVersion = context.extension.packageJSON.version || '0.0.0';
    const selectionInfo = getTrackedSelectionInfo();

    panel.webview.html = getWebviewHtml({
        htmlBody,
        pdfConfig,
        fileName,
        today,
        renderedStyleTags,
        pageBreakLines,
        blockSourceLines,
        totalSourceLines: lines.length,
        extensionVersion,
        selectionInfo,
        initialTypography
    });
}

function getWebviewHtml({
    htmlBody,
    pdfConfig,
    fileName,
    today,
    renderedStyleTags,
    pageBreakLines,
    blockSourceLines,
    totalSourceLines,
    extensionVersion,
    selectionInfo,
    initialTypography
}) {
    const configJson = JSON.stringify(pdfConfig);

    return /*html*/`<!DOCTYPE html>
<html lang="ja">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    ${renderedStyleTags}
    <style>
        :root {
            --scale: ${pdfConfig.scale};
            --margin-top: ${pdfConfig.marginTop};
            --margin-bottom: ${pdfConfig.marginBottom};
            --margin-left: ${pdfConfig.marginLeft};
            --margin-right: ${pdfConfig.marginRight};
        }
        * { box-sizing: border-box; }
        html, body {
            margin: 0 !important; padding: 0 !important;
            background: #e0e0e0;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", "Ubuntu", "Droid Sans", sans-serif, "Meiryo";
        }

        /* ===== Toolbar ===== */
        #toolbar {
            position: fixed; top: 0; left: 0; right: 0; z-index: 1001;
            background: #2d2d2d; color: #fff;
            display: flex; align-items: center; gap: 8px;
            padding: 4px 12px; font-size: 12px;
            box-shadow: 0 2px 6px rgba(0,0,0,0.3);
        }
        #toolbar button {
            background: #007acc; color: white; border: none;
            border-radius: 3px; padding: 4px 10px; cursor: pointer;
            font-size: 11px; white-space: nowrap;
        }
        #toolbar button:hover { background: #005a9e; }
        #toolbar button.active { background: #0d7a43; }
        #toolbar button.active:hover { background: #095f33; }
        #toolbar button.danger { background: #c44; }
        #toolbar button.danger:hover { background: #a33; }
        #toolbar .separator { width: 1px; height: 20px; background: #555; }
        #toolbar .page-info { color: #aaa; margin-left: auto; }

        /* ===== Settings Panel ===== */
        #settings-panel {
            position: fixed; top: 34px; right: 10px; z-index: 1000;
            background: #fff; border: 1px solid #ccc; border-radius: 6px;
            padding: 14px; width: 300px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.15);
            display: none; font-size: 12px;
            max-height: calc(100vh - 50px); overflow-y: auto;
        }
        #settings-panel.visible { display: block; }
        #settings-panel h3 { margin: 0 0 10px 0; font-size: 13px; border-bottom: 1px solid #eee; padding-bottom: 6px; }
        .sg { margin-bottom: 10px; }
        .sg label { display: block; font-weight: bold; margin-bottom: 3px; color: #333; font-size: 11px; }
        .sr { display: flex; gap: 6px; align-items: center; margin-bottom: 4px; }
        .sr span { min-width: 20px; font-size: 11px; color: #666; }
        .sr input[type="text"] { width: 65px; padding: 2px 5px; border: 1px solid #ccc; border-radius: 3px; font-size: 11px; }
        .sr input[type="range"] { flex: 1; }
        .sr .vd { min-width: 36px; text-align: right; font-size: 11px; color: #007acc; }
        .sg.preview-adjust.disabled { opacity: 0.5; }
        .sg.preview-adjust.disabled input[type="range"] { cursor: not-allowed; }
        .sg-hint { margin: 4px 0 0; color: #666; font-size: 10px; line-height: 1.4; }

        /* ===== Page container ===== */
        #page-container {
            display: flex; flex-direction: column; align-items: center;
            padding: 44px 20px 20px; gap: 0;
            transform-origin: top center;
        }

        /* ===== Page gap (clickable to insert page break) ===== */
        .page-gap {
            width: 100%; max-width: 800px;
            height: 24px;
            display: flex; align-items: center; justify-content: center;
            cursor: copy; position: relative;
        }
        .page-gap:hover { background: rgba(0,122,204,0.12); }
        .page-gap:hover::after {
            content: '+ 改ページ挿入';
            font-size: 10px; color: #007acc;
            background: white; padding: 2px 10px; border-radius: 999px;
            border: 2px dashed #007acc;
            box-shadow: 0 0 0 2px rgba(0,122,204,0.08);
        }

        /* ===== A4 page ===== */
        .a4-page {
            background: white;
            box-shadow: 0 2px 8px rgba(0,0,0,0.2);
            position: relative; overflow: visible;
        }
        .page-header {
            display: flex; justify-content: space-between; align-items: center;
            font-size: 9px; color: #888; position: absolute;
            top: 0; padding: 0 4px;
        }
        .page-footer {
            display: flex; justify-content: center; align-items: center;
            font-size: 9px; color: #888; position: absolute; bottom: 0;
        }
        .page-content {
            position: absolute; overflow: hidden;
            cursor: text; user-select: text;
        }
        .page-content * { cursor: text !important; }
        .page-content .md-block[data-source-line] { position: relative; }
        .mdpdf-root {
            width: 100%;
            min-height: 100%;
            overflow-wrap: break-word;
            color: #111;
            text-rendering: geometricPrecision;
            -webkit-font-smoothing: antialiased;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
        }
        .mdpdf-root input[type="checkbox"] {
            position: absolute;
            width: 1px;
            height: 1px;
            margin: 0;
            opacity: 0;
            pointer-events: none;
        }
        .mdpdf-root input[type="checkbox"] + label {
            position: relative;
            display: inline-block;
            min-height: 16px;
            padding-left: 24px;
            line-height: inherit;
            color: inherit;
            vertical-align: middle;
            cursor: text;
        }
        .mdpdf-root input[type="checkbox"] + label::before {
            content: "";
            position: absolute;
            left: 0;
            top: 50%;
            width: 16px;
            height: 16px;
            border: 2px solid #111;
            border-radius: 3px;
            background: #fff;
            transform: translateY(-50%);
            box-sizing: border-box;
        }
        .mdpdf-root input[type="checkbox"]:checked + label::after {
            content: "";
            position: absolute;
            left: 4px;
            top: 50%;
            width: 8px;
            height: 5px;
            border-left: 2px solid #111;
            border-bottom: 2px solid #111;
            transform: translateY(-65%) rotate(-45deg);
            box-sizing: border-box;
        }
        .mdpdf-status {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            vertical-align: middle;
            line-height: 1;
        }
        .mdpdf-status-check {
            position: relative;
            width: 16px;
            height: 16px;
            min-width: 16px;
            min-height: 16px;
        }
        .mdpdf-status-check::before {
            content: "";
            position: absolute;
            inset: 0;
            border: 2px solid #111;
            border-radius: 3px;
            background: #fff;
            box-sizing: border-box;
        }
        .mdpdf-status-check::after {
            content: "";
            position: absolute;
            left: 4px;
            top: 3px;
            width: 7px;
            height: 4px;
            border-left: 2px solid #111;
            border-bottom: 2px solid #111;
            transform: rotate(-45deg);
            box-sizing: border-box;
        }
        .mdpdf-status-cross {
            min-width: 16px;
            min-height: 16px;
            color: #c44;
            font-size: 17px;
            font-weight: 700;
        }
        body.pdf-faithful-mode .margin-guide {
            border-color: rgba(0, 0, 0, 0.08);
        }
        .margin-guide {
            position: absolute;
            border: 1px dashed rgba(0, 120, 215, 0.15);
            pointer-events: none;
        }
        .insert-marker {
            position: absolute;
            left: 0;
            right: 0;
            height: 0;
            border-top: 2px solid #007acc;
            pointer-events: none;
            z-index: 16;
        }
        .insert-marker::after {
            content: attr(data-label);
            position: absolute;
            right: 6px;
            top: -11px;
            padding: 1px 6px;
            border-radius: 999px;
            background: #007acc;
            color: #fff;
            font-size: 10px;
            font-weight: 700;
            white-space: nowrap;
            box-shadow: 0 1px 3px rgba(0,0,0,0.16);
        }
        .editor-cursor {
            position: absolute;
            left: 3px;
            width: 3px;
            border-radius: 999px;
            background: #e95420;
            box-shadow: 0 0 0 1px rgba(255,255,255,0.9), 0 0 0 2px rgba(233,84,32,0.18);
            pointer-events: none;
            z-index: 20;
        }

        /* ===== Page-break indicator on page ===== */
        .pb-indicator {
            position: absolute; bottom: 2px; right: 8px;
            font-size: 9px; color: #c44; cursor: pointer;
            background: rgba(255,255,255,0.9); padding: 1px 6px;
            border-radius: 3px; border: 1px solid #c44;
            z-index: 18;
        }
        .pb-indicator:hover { background: #fee; }

        /* Fixed insert button - never moves */
        #fixed-insert-btn {
            position: fixed;
            left: 8px; /* overridden by JS to align with page edge */
            top: 50%;
            transform: translateY(-50%);
            transition: left 0.15s ease;
            padding: 10px 6px;
            border: 1px solid #007acc;
            border-radius: 18px;
            background: #fff;
            color: #007acc;
            font-size: 11px;
            font-weight: 600;
            cursor: pointer;
            writing-mode: vertical-rl;
            text-orientation: mixed;
            letter-spacing: 0.08em;
            box-shadow: 0 4px 10px rgba(0,0,0,0.12);
            z-index: 1002;
        }
        #fixed-insert-btn:hover {
            background: #007acc;
            color: #fff;
        }

        #measure-area {
            position: absolute; left: -99999px; top: 0; visibility: hidden;
            box-sizing: border-box;
        }
    </style>
</head>
<body class="pdf-faithful-mode">
    <div id="toolbar">
        <button id="btn-save-md" title="現在のMarkdownを保存します">💾 保存</button>
        <button id="btn-export-pdf" title="Markdown PDF でPDFを出力します">📤 PDF出力</button>
        <div class="separator"></div>
        <button id="btn-insert-pb" title="マウス位置のテキストに対応する位置へ改ページ挿入。未指定時はエディタカーソル位置を使用">📄 改ページ挿入</button>
        <button id="btn-remove-nearest" title="最寄りの改ページ削除">🗑 最寄り削除</button>
        <button id="btn-remove-all" class="danger" title="全改ページ削除">✕ 全削除</button>
        <div class="separator"></div>
        <button id="btn-settings">⚙ 設定</button>
        <span class="page-info" id="page-info"></span>
        <span style="color:#666;font-size:10px;margin-left:8px;" title="Markdown A4 Preview">v${extensionVersion}</span>
    </div>

    <button id="fixed-insert-btn" title="改ページ挿入（エディタカーソル位置）">改ページ挿入</button>

    <div id="settings-panel">
        <h3>Markdown PDF 設定</h3>
        <div class="sg">
            <label>マージン</label>
            <div class="sr"><span>上:</span><input type="text" id="set-mt" value="${pdfConfig.marginTop}" data-key="margin.top"></div>
            <div class="sr"><span>下:</span><input type="text" id="set-mb" value="${pdfConfig.marginBottom}" data-key="margin.bottom"></div>
            <div class="sr"><span>左:</span><input type="text" id="set-ml" value="${pdfConfig.marginLeft}" data-key="margin.left"></div>
            <div class="sr"><span>右:</span><input type="text" id="set-mr" value="${pdfConfig.marginRight}" data-key="margin.right"></div>
        </div>
        <div class="sg">
            <label>スケール</label>
            <div class="sr">
                <input type="range" id="set-scale" min="0.5" max="1.5" step="0.05" value="${pdfConfig.scale}">
                <span class="vd" id="scale-val">${pdfConfig.scale}</span>
            </div>
        </div>
        <div class="sg preview-adjust" id="line-height-group">
            <label>行間 (line-height)</label>
            <div class="sr">
                <input type="range" id="set-lh" min="1.0" max="2.5" step="0.01" value="1.6">
                <span class="vd" id="lh-val">1.6</span>
            </div>
            <p class="sg-hint">変更時に markdown-pdf 用の管理 CSS へ保存します。</p>
        </div>
        <div class="sg preview-adjust" id="font-size-group">
            <label>フォントサイズ</label>
            <div class="sr">
                <input type="range" id="set-fs" min="8" max="24" step="1" value="14">
                <span class="vd" id="fs-val">14px</span>
            </div>
            <p class="sg-hint">PDF と同じ CSS を更新するので、プレビューと出力がそろいます。</p>
        </div>
    </div>

    <div id="page-container"></div>
    <div id="measure-area"></div>

    <script>
        const vscode = acquireVsCodeApi();
        const pdfConfig = ${configJson};
        const htmlBody = ${JSON.stringify(htmlBody)};
        const fileName = ${JSON.stringify(fileName)};
        const today = ${JSON.stringify(today)};
        const pageBreakLines = ${JSON.stringify(pageBreakLines)};
        const blockSourceLines = ${JSON.stringify(blockSourceLines)};
        const totalSourceLines = ${JSON.stringify(totalSourceLines)};
        const initialSelection = ${JSON.stringify(selectionInfo)};
        const initialTypography = ${JSON.stringify(initialTypography)};

        const PX_PER_MM = 96 / 25.4;
        const savedState = vscode.getState() || {};
        const previewState = {
            lineHeight: typeof initialTypography.lineHeightRatio === 'number' ? initialTypography.lineHeightRatio : ${DEFAULT_MARKDOWN_PDF_LINE_HEIGHT_RATIO},
            fontSize: typeof initialTypography.fontSizePx === 'number' ? initialTypography.fontSizePx : ${DEFAULT_MARKDOWN_PDF_FONT_SIZE},
            uiZoom: typeof savedState.uiZoom === 'number' ? savedState.uiZoom : 1
        };
        const selectionState = {
            anchorLine: typeof initialSelection.anchorLine === 'number' ? initialSelection.anchorLine : -1,
            activeLine: typeof initialSelection.activeLine === 'number' ? initialSelection.activeLine : -1,
            startLine: typeof initialSelection.startLine === 'number' ? initialSelection.startLine : -1,
            endLine: typeof initialSelection.endLine === 'number' ? initialSelection.endLine : -1,
            isEmpty: initialSelection.isEmpty !== false
        };
        const interactionState = {
            insertLine: -1,
            totalPages: 0
        };

        function cssUnitToPx(v) {
            if (typeof v === 'number') return v;
            const s = String(v).trim(), n = parseFloat(s);
            if (s.endsWith('cm')) return n * 10 * PX_PER_MM;
            if (s.endsWith('mm')) return n * PX_PER_MM;
            if (s.endsWith('in')) return n * 96;
            return n;
        }

        const scale = pdfConfig.scale || 1;
        // Page size is fixed A4 (scale does NOT affect page dimensions)
        // Scale only affects content rendering (smaller scale = more content per page)
        const pageWidthPx = 210 * PX_PER_MM;
        const pageHeightPx = 297 * PX_PER_MM;
        const mTop = cssUnitToPx(pdfConfig.marginTop);
        const mBot = cssUnitToPx(pdfConfig.marginBottom);
        const mLeft = cssUnitToPx(pdfConfig.marginLeft);
        const mRight = cssUnitToPx(pdfConfig.marginRight);
        const cWidth = pageWidthPx - mLeft - mRight;
        const cHeight = pageHeightPx - mTop - mBot;

        function getFontSizePx() {
            return previewState.fontSize;
        }

        function getLineHeightPx() {
            return previewState.fontSize * previewState.lineHeight;
        }

        function persistPreviewState() {
            vscode.setState({
                uiZoom: previewState.uiZoom
            });
        }

        function clamp(value, min, max) {
            return Math.max(min, Math.min(max, value));
        }

        function formatLineHeightValue(value) {
            return Number(value.toFixed(2)).toString();
        }

        function formatInsertLabel(insertLine) {
            if (insertLine < 0) {
                return '';
            }
            if (insertLine >= totalSourceLines) {
                return '末尾に改ページ';
            }
            return 'L' + (insertLine + 1) + ' の前で改ページ';
        }

        function updatePageInfo(total) {
            interactionState.totalPages = total;
            const parts = [
                total + ' ページ',
                '表示 ' + Math.round(previewState.uiZoom * 100) + '%',
                'PDF忠実'
            ];
            document.getElementById('page-info').textContent = parts.join(' | ');
        }

        function applyPreviewZoom() {
            const container = document.getElementById('page-container');
            container.style.zoom = previewState.uiZoom;
            updatePageInfo(interactionState.totalPages || 0);
            positionFixedInsertBtn();
        }

        function positionFixedInsertBtn() {
            const btn = document.getElementById('fixed-insert-btn');
            if (!btn) return;
            const firstPage = document.querySelector('.a4-page');
            if (!firstPage) return;
            const pageRect = firstPage.getBoundingClientRect();
            const btnWidth = btn.offsetWidth || 30;
            btn.style.left = Math.max(2, pageRect.left - btnWidth - 2) + 'px';
        }

        function updatePreviewAdjustControls() {
            const lhSlider = document.getElementById('set-lh');
            const lhDisp = document.getElementById('lh-val');
            const fsSlider = document.getElementById('set-fs');
            const fsDisp = document.getElementById('fs-val');

            lhSlider.value = String(previewState.lineHeight);
            fsSlider.value = String(previewState.fontSize);
            lhDisp.textContent = formatLineHeightValue(previewState.lineHeight);
            fsDisp.textContent = previewState.fontSize + 'px';
        }

        function applyPreviewMode() {
            document.body.classList.add('pdf-faithful-mode');
            updatePreviewAdjustControls();
            updatePageInfo(interactionState.totalPages || 0);
        }

        function updateSelectionState(nextSelection) {
            selectionState.anchorLine = typeof nextSelection?.anchorLine === 'number' ? nextSelection.anchorLine : -1;
            selectionState.activeLine = typeof nextSelection?.activeLine === 'number' ? nextSelection.activeLine : -1;
            selectionState.startLine = typeof nextSelection?.startLine === 'number' ? nextSelection.startLine : -1;
            selectionState.endLine = typeof nextSelection?.endLine === 'number' ? nextSelection.endLine : -1;
            selectionState.isEmpty = nextSelection?.isEmpty !== false;
        }

        function getBlockLineRange(block) {
            const start = Number(block.dataset.sourceLine || -1);
            const rawEnd = Number(block.dataset.sourceLineEnd || start);
            return {
                start,
                end: rawEnd >= start ? rawEnd : start
            };
        }

        function findClosestBlockForLine(line) {
            if (!Number.isInteger(line) || line < 0) {
                return null;
            }

            let best = null;
            document.querySelectorAll('.page-content').forEach((pageContent, pageIndex) => {
                Array.from(pageContent.querySelectorAll(':scope > .md-block[data-source-line]')).forEach((block, blockIndex) => {
                    const range = getBlockLineRange(block);
                    if (range.start < 0) {
                        return;
                    }

                    const distance = line < range.start
                        ? range.start - line
                        : (line > range.end ? line - range.end : 0);

                    if (
                        !best ||
                        distance < best.distance ||
                        (distance === best.distance && pageIndex < best.pageIndex) ||
                        (distance === best.distance && pageIndex === best.pageIndex && blockIndex < best.blockIndex)
                    ) {
                        best = {
                            pageContent,
                            block,
                            pageIndex,
                            blockIndex,
                            distance,
                            start: range.start,
                            end: range.end
                        };
                    }
                });
            });

            return best;
        }

        function getCursorTopForBlock(target) {
            if (!target) {
                return 0;
            }

            const lineHeight = getLineHeightPx();
            const available = Math.max(0, target.block.offsetHeight - lineHeight);
            if (target.end <= target.start || selectionState.activeLine <= target.start) {
                return target.block.offsetTop + Math.min(4, available);
            }

            const ratio = clamp(
                (selectionState.activeLine - target.start) / Math.max(1, (target.end - target.start) + 1),
                0,
                1
            );
            return target.block.offsetTop + Math.round(available * ratio);
        }

        function renderEditorCursor() {
            document.querySelectorAll('.editor-cursor').forEach(cursor => cursor.remove());
        }

        // Reposition on scroll and resize
        window.addEventListener('scroll', positionFixedInsertBtn);
        window.addEventListener('resize', positionFixedInsertBtn);

        function toLayoutPixels(renderedPixels) {
            return renderedPixels / previewState.uiZoom;
        }

        function getDisplayTopFromRange(range, pageRect, fallbackTop) {
            if (!range || typeof range.getBoundingClientRect !== 'function') {
                return fallbackTop;
            }
            const rect = range.getBoundingClientRect();
            if (!rect || (!rect.width && !rect.height)) {
                return fallbackTop;
            }
            return toLayoutPixels((rect.top - pageRect.top) + ((rect.height || 16) / 2));
        }

        function getBlockFromNode(node, pageContent) {
            if (!node) {
                return null;
            }
            const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
            if (!element) {
                return null;
            }
            const block = element.closest('.md-block[data-source-line]');
            return block && pageContent.contains(block) ? block : null;
        }

        function getCaretRangeFromPoint(clientX, clientY) {
            if (typeof document.caretRangeFromPoint === 'function') {
                return document.caretRangeFromPoint(clientX, clientY);
            }
            if (typeof document.caretPositionFromPoint === 'function') {
                const position = document.caretPositionFromPoint(clientX, clientY);
                if (!position) {
                    return null;
                }
                const range = document.createRange();
                range.setStart(position.offsetNode, position.offset);
                range.collapse(true);
                return range;
            }
            return null;
        }

        function resolveBoundaryTarget(pageEl, pageContent, clientX, clientY, insertAfterLine) {
            const blocks = Array.from(pageContent.querySelectorAll(':scope > .md-block[data-source-line]'));
            const pageRect = pageEl.getBoundingClientRect();
            if (!blocks.length) {
                return {
                    line: insertAfterLine,
                    top: mTop,
                };
            }

            const boundaries = [];
            blocks.forEach((block, index) => {
                const rect = block.getBoundingClientRect();
                boundaries.push({
                    line: Number(block.dataset.sourceLine || -1),
                    top: toLayoutPixels(rect.top - pageRect.top),
                    label: formatInsertLabel(Number(block.dataset.sourceLine || -1))
                });
                if (index === blocks.length - 1) {
                    boundaries.push({
                        line: insertAfterLine,
                        top: toLayoutPixels(rect.bottom - pageRect.top),
                        label: formatInsertLabel(insertAfterLine)
                    });
                }
            });

            const best = boundaries.reduce((nearest, candidate) => {
                if (!nearest) {
                    return candidate;
                }
                const nearestDistance = Math.abs((nearest.top * previewState.uiZoom + pageRect.top) - clientY);
                const candidateDistance = Math.abs((candidate.top * previewState.uiZoom + pageRect.top) - clientY);
                return candidateDistance < nearestDistance ? candidate : nearest;
            }, null) || { line: insertAfterLine, top: mTop };

            return best;
        }

        function setInsertTarget(action, target) {
            if (!target) {
                return;
            }
            interactionState.insertLine = target.line;
            renderInsertMarker();
        }

        function resolveLineWithinBlock(block, clientY, insertAfterLine) {
            const range = getBlockLineRange(block);
            if (range.start < 0) {
                return -1;
            }
            const blockRect = block.getBoundingClientRect();
            const maxLine = Math.max(range.start, Math.min(insertAfterLine, range.end + 1));
            const slotCount = Math.max(1, maxLine - range.start);
            const ratio = clamp(
                (clientY - blockRect.top) / Math.max(1, blockRect.height || 1),
                0,
                1
            );
            return clamp(range.start + Math.round(ratio * slotCount), range.start, maxLine);
        }

        function getDisplayTopFromClientY(pageEl, clientY) {
            const pageRect = pageEl.getBoundingClientRect();
            return toLayoutPixels(clientY - pageRect.top);
        }

        function resolveInsertTarget(pageEl, pageContent, clientX, clientY, insertAfterLine) {
            const range = getCaretRangeFromPoint(clientX, clientY);
            const blockFromCaret = getBlockFromNode(range?.startContainer, pageContent);
            const blockFromElement = getBlockFromNode(document.elementFromPoint(clientX, clientY), pageContent);
            const block = blockFromCaret || blockFromElement;
            if (block) {
                const pageRect = pageEl.getBoundingClientRect();
                const blockRect = block.getBoundingClientRect();
                const line = resolveLineWithinBlock(block, clientY, insertAfterLine);
                return {
                    line,
                    top: getDisplayTopFromRange(range, pageRect, getDisplayTopFromClientY(pageEl, clientY))
                };
            }
            return resolveBoundaryTarget(pageEl, pageContent, clientX, clientY, insertAfterLine);
        }

        function updateInsertTargetFromSelection(pageEl, pageContent, action, insertAfterLine) {
            const selection = window.getSelection();
            if (!selection || selection.rangeCount === 0) {
                return;
            }
            const range = selection.getRangeAt(0);
            if (!pageContent.contains(range.commonAncestorContainer)) {
                return;
            }
            const selectedBlock = getBlockFromNode(range.startContainer, pageContent);
            if (selectedBlock) {
                const pageRect = pageEl.getBoundingClientRect();
                const rects = range.getClientRects();
                const rect = rects.length ? rects[0] : range.getBoundingClientRect();
                const pointY = rect && (rect.height || rect.width)
                    ? rect.top + ((rect.height || 16) / 2)
                    : selectedBlock.getBoundingClientRect().top;
                const line = resolveLineWithinBlock(selectedBlock, pointY, insertAfterLine);
                setInsertTarget(action, {
                    line,
                    top: getDisplayTopFromRange(range, pageRect, getDisplayTopFromClientY(pageEl, pointY))
                });
                return;
            }
            const rects = range.getClientRects();
            const rect = rects.length ? rects[0] : range.getBoundingClientRect();
            if (!rect || (!rect.width && !rect.height)) {
                return;
            }
            setInsertTarget(action, resolveInsertTarget(pageEl, pageContent, rect.left, rect.top + (rect.height / 2), insertAfterLine));
        }

        function getInsertTopForTarget(target, insertLine) {
            if (!target) {
                return 0;
            }
            const rangeSize = Math.max(1, (target.end - target.start) + 1);
            const ratio = clamp((insertLine - target.start) / rangeSize, 0, 1);
            return target.block.offsetTop + Math.round((target.block.offsetHeight || getLineHeightPx()) * ratio);
        }

        function renderInsertMarker() {
            document.querySelectorAll('.insert-marker').forEach(marker => marker.remove());
            if (!Number.isInteger(interactionState.insertLine) || interactionState.insertLine < 0) {
                return;
            }

            const target = interactionState.insertLine >= totalSourceLines
                ? findClosestBlockForLine(Math.max(0, totalSourceLines - 1))
                : findClosestBlockForLine(interactionState.insertLine);
            if (!target) {
                return;
            }

            const marker = document.createElement('div');
            marker.className = 'insert-marker';
            marker.style.top = getInsertTopForTarget(target, interactionState.insertLine) + 'px';
            marker.dataset.label = formatInsertLabel(interactionState.insertLine);
            target.pageContent.appendChild(marker);
        }

        // Content height available per page in layout (zoom-free) pixels.
        // All measurements in expandMeasuredBlocks/paginate use this unit.
        const cHeightLayout = cHeight / scale;

        function shouldReplaceStatusSymbol(textNode) {
            if (!textNode || !textNode.parentElement) {
                return false;
            }
            return !textNode.parentElement.closest('code, pre, script, style');
        }

        function createStatusSymbolFragment(text) {
            const fragment = document.createDocumentFragment();
            for (const char of text) {
                if (char === '✅') {
                    const check = document.createElement('span');
                    check.className = 'mdpdf-status mdpdf-status-check';
                    check.setAttribute('role', 'img');
                    check.setAttribute('aria-label', 'checked');
                    fragment.appendChild(check);
                    continue;
                }
                if (char === '❌') {
                    const cross = document.createElement('span');
                    cross.className = 'mdpdf-status mdpdf-status-cross';
                    cross.setAttribute('role', 'img');
                    cross.setAttribute('aria-label', 'not available');
                    cross.textContent = '×';
                    fragment.appendChild(cross);
                    continue;
                }
                fragment.appendChild(document.createTextNode(char));
            }
            return fragment;
        }

        function normalizeStatusSymbols(root) {
            if (!root) {
                return;
            }

            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
                acceptNode(node) {
                    if (!/[✅❌]/.test(node.nodeValue || '')) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    return shouldReplaceStatusSymbol(node)
                        ? NodeFilter.FILTER_ACCEPT
                        : NodeFilter.FILTER_REJECT;
                }
            });

            const targets = [];
            let current = walker.nextNode();
            while (current) {
                targets.push(current);
                current = walker.nextNode();
            }

            for (const node of targets) {
                const parent = node.parentNode;
                if (!parent) {
                    continue;
                }
                parent.replaceChild(createStatusSymbolFragment(node.nodeValue || ''), node);
            }
        }

        function renderPages() {
            const m = document.getElementById('measure-area');
            m.className = 'mdpdf-root';
            // Measure WITHOUT zoom so getBoundingClientRect returns layout px.
            // Width = cWidth/scale = the CSS px width that content will occupy
            // (page-content also uses this width, then zoom scales it to cWidth).
            m.style.width = (cWidth / scale) + 'px';
            m.style.fontSize = getFontSizePx() + 'px';
            m.style.lineHeight = getLineHeightPx() + 'px';
            m.style.zoom = '1';   // measure in layout px, not viewport px
            m.style.transform = 'none';
            m.innerHTML = htmlBody;
            normalizeStatusSymbols(m);

            const imgs = m.querySelectorAll('img');
            Promise.all(Array.from(imgs).map(img =>
                img.complete ? Promise.resolve() :
                new Promise(r => { img.onload = r; img.onerror = r; })
            )).then(() => paginate(m));
        }

        function createMeasuredTable(tableEl, rows, includeCaption) {
            const table = tableEl.cloneNode(false);
            const children = Array.from(tableEl.children || []);

            for (const child of children) {
                const tag = child.tagName;
                if (tag === 'CAPTION') {
                    if (includeCaption) {
                        table.appendChild(child.cloneNode(true));
                    }
                    continue;
                }
                if (tag === 'COLGROUP' || tag === 'THEAD') {
                    table.appendChild(child.cloneNode(true));
                }
            }

            const tbody = document.createElement('tbody');
            for (const row of rows) {
                tbody.appendChild(row.cloneNode(true));
            }
            table.appendChild(tbody);
            return table;
        }

        function getMeasureScratch(measureRoot) {
            let scratch = measureRoot.querySelector(':scope > .measure-scratch');
            if (!scratch) {
                scratch = document.createElement('div');
                scratch.className = 'measure-scratch';
                scratch.style.cssText = [
                    'position:absolute',
                    'left:0',
                    'top:0',
                    'width:100%',
                    'visibility:hidden',
                    'pointer-events:none'
                ].join(';');
                measureRoot.appendChild(scratch);
            }
            return scratch;
        }

        function measureFragmentHeight(measureRoot, element) {
            const scratch = getMeasureScratch(measureRoot);
            scratch.replaceChildren(element);
            const height = element.getBoundingClientRect().height;
            scratch.replaceChildren();
            return height;
        }

        function estimateTableFragmentLineRange(sourceLine, sourceLineEnd, totalRows, rowStartIndex, rowCount, includeCaption) {
            if (sourceLine < 0 || sourceLineEnd < sourceLine || totalRows <= 0) {
                return { sourceLine, sourceLineEnd: Math.max(sourceLine, sourceLineEnd) };
            }

            const headerLineCount = Math.min(2, Math.max(0, sourceLineEnd - sourceLine));
            const bodyStartLine = Math.min(sourceLineEnd, sourceLine + headerLineCount);
            const bodyLineCount = Math.max(1, (sourceLineEnd - bodyStartLine) + 1);
            const safeRowStart = clamp(rowStartIndex, 0, totalRows - 1);
            const safeRowCount = clamp(rowCount, 1, totalRows - safeRowStart);
            const fragmentStart = includeCaption
                ? sourceLine
                : bodyStartLine + Math.floor((bodyLineCount * safeRowStart) / totalRows);
            const fragmentExclusiveEnd = safeRowStart + safeRowCount >= totalRows
                ? sourceLineEnd + 1
                : bodyStartLine + Math.ceil((bodyLineCount * (safeRowStart + safeRowCount)) / totalRows);

            return {
                sourceLine: fragmentStart,
                sourceLineEnd: Math.max(fragmentStart, Math.min(sourceLineEnd, fragmentExclusiveEnd - 1))
            };
        }

        function splitTableIntoFragments(tableEl, sourceLine, sourceLineEnd, measureRoot) {
            const rows = Array.from(tableEl.tBodies || []).flatMap(section => Array.from(section.rows || []));
            if (!rows.length) {
                return [{
                    height: tableEl.getBoundingClientRect().height,
                    html: tableEl.outerHTML,
                    isPB: false,
                    breakLineNum: -1,
                    sourceLine,
                    sourceLineEnd
                }];
            }

            const fragments = [];
            let currentRows = [];
            let lastMeasuredHeight = 0;
            let currentRowStartIndex = 0;

            const finalizeFragment = (includeCaption) => {
                if (!currentRows.length) {
                    return;
                }
                const fragmentTable = createMeasuredTable(tableEl, currentRows, includeCaption);
                const height = measureFragmentHeight(measureRoot, fragmentTable);
                const lineRange = estimateTableFragmentLineRange(
                    sourceLine,
                    sourceLineEnd,
                    rows.length,
                    currentRowStartIndex,
                    currentRows.length,
                    includeCaption
                );
                fragments.push({
                    height,
                    html: fragmentTable.outerHTML,
                    isPB: false,
                    breakLineNum: -1,
                    breakOrdinal: -1,
                    sourceLine: lineRange.sourceLine,
                    sourceLineEnd: lineRange.sourceLineEnd
                });
                currentRows = [];
                lastMeasuredHeight = 0;
            };

            rows.forEach((row, index) => {
                if (!currentRows.length) {
                    currentRowStartIndex = index;
                }
                const nextRows = currentRows.concat(row);
                const candidateTable = createMeasuredTable(tableEl, nextRows, fragments.length === 0);
                const candidateHeight = measureFragmentHeight(measureRoot, candidateTable);

                if (currentRows.length > 0 && candidateHeight > cHeightLayout) {
                    finalizeFragment(fragments.length === 0);
                    currentRows = [row];
                    currentRowStartIndex = index;
                    const singleRowTable = createMeasuredTable(tableEl, currentRows, fragments.length === 0);
                    lastMeasuredHeight = measureFragmentHeight(measureRoot, singleRowTable);
                } else {
                    currentRows = nextRows;
                    lastMeasuredHeight = candidateHeight;
                }

                if (index === rows.length - 1 && currentRows.length > 0) {
                    const finalTable = createMeasuredTable(tableEl, currentRows, fragments.length === 0);
                    const lineRange = estimateTableFragmentLineRange(
                        sourceLine,
                        sourceLineEnd,
                        rows.length,
                        currentRowStartIndex,
                        currentRows.length,
                        fragments.length === 0
                    );
                    fragments.push({
                        height: lastMeasuredHeight || measureFragmentHeight(measureRoot, finalTable),
                        html: finalTable.outerHTML,
                        isPB: false,
                        breakLineNum: -1,
                        breakOrdinal: -1,
                        sourceLine: lineRange.sourceLine,
                        sourceLineEnd: lineRange.sourceLineEnd
                    });
                }
            });
            return fragments;
        }

        function expandMeasuredBlocks(measureRoot, rawBlocks) {
            const expanded = [];
            expanded._pbLineIdx = 0;
            const measureRect = measureRoot.getBoundingClientRect();
            let previousBottom = 0;
            rawBlocks.forEach((el, index) => {
                const isPB = el.classList.contains('page') ||
                    (el.style && el.style.pageBreakBefore === 'always') ||
                    (el.style && el.style.pageBreakAfter === 'always') ||
                    (el.tagName === 'DIV' && el.style.cssText.includes('page-break'));
                let breakLineNum = -1;
                let breakOrdinal = -1;
                if (isPB && expanded._pbLineIdx < pageBreakLines.length) {
                    breakOrdinal = expanded._pbLineIdx;
                    breakLineNum = pageBreakLines[expanded._pbLineIdx++];
                }

                const sourceLine = blockSourceLines[index] ?? -1;
                const nextSourceLine = blockSourceLines[index + 1] ?? totalSourceLines;
                const sourceLineEnd = sourceLine >= 0
                    ? Math.max(sourceLine, nextSourceLine - 1)
                    : -1;
                const rect = el.getBoundingClientRect();
                const top = rect.top - measureRect.top;
                const bottom = rect.bottom - measureRect.top;
                const flowHeight = Math.max(rect.height, bottom - previousBottom);

                // Store both margins for margin-collapse compensation at page boundaries
                const cs = window.getComputedStyle(el);
                const computedMarginTop = parseFloat(cs.marginTop) || 0;
                const computedMarginBottom = parseFloat(cs.marginBottom) || 0;

                if (!isPB && el.tagName === 'TABLE') {
                    const fragments = splitTableIntoFragments(el, sourceLine, sourceLineEnd, measureRoot);
                    if (fragments.length > 0) {
                        fragments[0].height += Math.max(0, top - previousBottom);
                        fragments[0].marginTop = computedMarginTop;
                    }
                    // Other fragments have no extra margins; last fragment gets table's marginBottom
                    fragments.forEach((f, i) => {
                        if (i > 0 && f.marginTop === undefined) f.marginTop = 0;
                        if (f.marginBottom === undefined) f.marginBottom = 0;
                    });
                    if (fragments.length > 0) {
                        fragments[fragments.length - 1].marginBottom = computedMarginBottom;
                    }
                    expanded.push(...fragments);
                    previousBottom = bottom;
                    return;
                }

                expanded.push({
                    height: flowHeight,
                    html: el.outerHTML,
                    isPB,
                    breakLineNum,
                    breakOrdinal,
                    sourceLine,
                    sourceLineEnd,
                    marginTop: computedMarginTop,
                    marginBottom: computedMarginBottom
                });
                previousBottom = bottom;
            });

            delete expanded._pbLineIdx;
            return expanded;
        }

        function paginate(m) {
            const container = document.getElementById('page-container');
            container.innerHTML = '';

            const blocks = Array.from(m.children);
            if (!blocks.length) {
                container.appendChild(createGap(0));
                container.appendChild(createPage(1, 1, '', [], -1, -1, totalSourceLines));
                updatePageInfo(1);
                applyPreviewZoom();
                renderEditorCursor();
                renderInsertMarker();
                return;
            }

            const infos = expandMeasuredBlocks(m, blocks);

            const pages = [];
            let cur = [];
            let curH = 0;
            const getFirstSourceLine = (blocksOnPage) => {
                for (const block of blocksOnPage) {
                    if (typeof block.sourceLine === 'number' && block.sourceLine >= 0) {
                        return block.sourceLine;
                    }
                }
                return -1;
            };

            // Track last block on current page for margin collapse compensation
            let prevBlock = null;

            for (const b of infos) {
                const hasPBBefore = b.html.includes('page-break-before: always') ||
                    b.html.includes('page-break-before:always');

                if (hasPBBefore && cur.length > 0) {
                    pages.push({ blocks: cur, breakLineNum: b.breakLineNum, firstLine: getFirstSourceLine(cur) });
                    prevBlock = cur[cur.length - 1] || null;
                    cur = []; curH = 0;
                }

                // Margin collapse compensation at page boundary:
                // In continuous flow, prev.marginBottom and b.marginTop collapse into
                // max(prev.marginBottom, b.marginTop). When split across pages, both
                // margins render independently. The extra space is approximately
                // min(prev.marginBottom, b.marginTop) — the margin that was "free"
                // during continuous measurement but must now be accounted for.
                let boundaryCost = 0;
                if (cur.length === 0 && prevBlock && pages.length > 0) {
                    const pMB = prevBlock.marginBottom || 0;
                    const bMT = b.marginTop || 0;
                    boundaryCost = Math.min(pMB, bMT);
                }

                if (curH + b.height + boundaryCost > cHeightLayout && cur.length > 0) {
                    pages.push({ blocks: cur, breakLineNum: -1, breakOrdinal: -1, firstLine: getFirstSourceLine(cur) });
                    prevBlock = cur[cur.length - 1] || null;
                    cur = []; curH = 0;
                    // Recalculate boundaryCost for the fresh page
                    if (prevBlock) {
                        const pMB = prevBlock.marginBottom || 0;
                        const bMT = b.marginTop || 0;
                        boundaryCost = Math.min(pMB, bMT);
                    }
                }

                if (b.isPB) {
                    if (cur.length > 0) {
                        pages.push({ blocks: cur, breakLineNum: b.breakLineNum, breakOrdinal: b.breakOrdinal, firstLine: getFirstSourceLine(cur) });
                        prevBlock = cur[cur.length - 1] || null;
                    }
                    cur = []; curH = 0;
                    continue;
                }

                cur.push(b);
                curH += b.height + boundaryCost;
            }
            if (cur.length > 0) pages.push({ blocks: cur, breakLineNum: -1, breakOrdinal: -1, firstLine: getFirstSourceLine(cur) });
            if (!pages.length) pages.push({ blocks: [], breakLineNum: -1, breakOrdinal: -1, firstLine: 0 });

            const total = pages.length;
            container.appendChild(createGap(Math.max(0, pages[0].firstLine)));
            pages.forEach((pg, i) => {
                const html = pg.blocks.map(b => b.html).join('\\n');
                const insertAfterLine = i + 1 < pages.length
                    ? Math.max(0, pages[i + 1].firstLine)
                    : totalSourceLines;
                container.appendChild(createPage(i + 1, total, html, pg.blocks, pg.breakLineNum, pg.breakOrdinal, insertAfterLine));
                container.appendChild(createGap(insertAfterLine));
            });

            updatePageInfo(total);
            applyPreviewZoom();
            renderEditorCursor();
            renderInsertMarker();
        }

        function createGap(insertLine) {
            const gap = document.createElement('div');
            gap.className = 'page-gap';
            gap.style.maxWidth = pageWidthPx + 'px';
            gap.addEventListener('click', () => {
                vscode.postMessage({ command: 'insertPageBreak', insertLine: insertLine });
            });
            return gap;
        }

        function createPage(num, total, html, blocks, breakLineNum, breakOrdinal, insertAfterLine) {
            const pg = document.createElement('div');
            pg.className = 'a4-page';
            pg.style.width = pageWidthPx + 'px';
            pg.style.height = pageHeightPx + 'px';

            // Margin guide
            const g = document.createElement('div');
            g.className = 'margin-guide';
            g.style.cssText = 'top:'+mTop+'px;left:'+mLeft+'px;width:'+cWidth+'px;height:'+cHeight+'px;';
            pg.appendChild(g);

            // Header
            const hdr = document.createElement('div');
            hdr.className = 'page-header';
            hdr.style.cssText = 'top:0;left:'+mLeft+'px;right:'+mRight+'px;height:'+mTop+'px;line-height:'+mTop+'px;';
            hdr.innerHTML = '<span>'+fileName+'</span><span>'+today+'</span>';
            pg.appendChild(hdr);

            // Content
            const c = document.createElement('div');
            c.className = 'page-content mdpdf-root';
            c.style.cssText = 'top:'+mTop+'px;left:'+mLeft+'px;width:'+(cWidth/scale)+'px;height:'+(cHeight/scale)+'px;font-size:'+getFontSizePx()+'px;line-height:'+getLineHeightPx()+'px;zoom:'+scale+';overflow:hidden;';
            c.innerHTML = html;
            Array.from(c.children).forEach((child, index) => {
                const block = blocks[index];
                if (!block || typeof block.sourceLine !== 'number' || block.sourceLine < 0) {
                    return;
                }
                child.classList.add('md-block');
                child.dataset.sourceLine = String(block.sourceLine);
                if (typeof block.sourceLineEnd === 'number' && block.sourceLineEnd >= block.sourceLine) {
                    child.dataset.sourceLineEnd = String(block.sourceLineEnd);
                }
            });
            pg.appendChild(c);

            // Click / selection determines the exact insertion point.
            c.addEventListener('click', event => {
                const target = resolveInsertTarget(pg, c, event.clientX, event.clientY, insertAfterLine);
                if (target && typeof target.line === 'number' && target.line >= 0) {
                    setInsertTarget('click', target);
                }
            });
            c.addEventListener('mouseup', () => {
                updateInsertTargetFromSelection(pg, c, 'selection', insertAfterLine);
            });

            // Footer
            const ftr = document.createElement('div');
            ftr.className = 'page-footer';
            ftr.style.cssText = 'bottom:0;left:'+mLeft+'px;right:'+mRight+'px;height:'+mBot+'px;line-height:'+mBot+'px;';
            ftr.innerHTML = '<span>'+num+' / '+total+'</span>';
            pg.appendChild(ftr);

            // Page-break indicator (if this page ends with explicit break)
            if (breakLineNum >= 0) {
                const ind = document.createElement('div');
                ind.className = 'pb-indicator';
                ind.textContent = '✕ 改ページ (L' + (breakLineNum + 1) + ')';
                ind.title = 'クリックでこの改ページを削除';
                ind.addEventListener('click', event => {
                    event.preventDefault();
                    event.stopPropagation();
                    vscode.postMessage({
                        command: 'removePageBreak',
                        line: breakLineNum,
                        ordinal: breakOrdinal,
                        hintLine: breakLineNum
                    });
                });
                pg.appendChild(ind);
            }

            return pg;
        }

        // ===== Toolbar buttons =====
        document.getElementById('btn-save-md').addEventListener('click', () => {
            vscode.postMessage({ command: 'saveMarkdown' });
        });
        document.getElementById('btn-export-pdf').addEventListener('click', () => {
            vscode.postMessage({ command: 'exportPdf' });
        });
        document.getElementById('btn-insert-pb').addEventListener('click', () => {
            const insertLine = Number.isInteger(interactionState.insertLine) && interactionState.insertLine >= 0
                ? interactionState.insertLine
                : -1;
            vscode.postMessage({ command: 'insertPageBreak', insertLine });
        });
        document.getElementById('btn-remove-nearest').addEventListener('click', () => {
            vscode.postMessage({ command: 'removePageBreak', line: -1 });
        });
        document.getElementById('btn-remove-all').addEventListener('click', () => {
            // Handled by VSCode command
            vscode.postMessage({ command: 'removeAllPageBreaks' });
        });

        // ===== Fixed insert button (position: fixed, never moves) =====
        document.getElementById('fixed-insert-btn').addEventListener('click', () => {
            const insertLine = Number.isInteger(interactionState.insertLine) && interactionState.insertLine >= 0
                ? interactionState.insertLine
                : -1;
            vscode.postMessage({ command: 'insertPageBreak', insertLine });
        });

        // ===== Settings =====
        document.getElementById('btn-settings').addEventListener('click', () => {
            document.getElementById('settings-panel').classList.toggle('visible');
        });

        document.querySelectorAll('#settings-panel input[type="text"]').forEach(input => {
            input.addEventListener('change', () => {
                vscode.postMessage({ command: 'updateSetting', key: input.dataset.key, value: input.value });
            });
        });

        const scaleSlider = document.getElementById('set-scale');
        const scaleDisp = document.getElementById('scale-val');
        scaleSlider.addEventListener('input', () => { scaleDisp.textContent = scaleSlider.value; });
        scaleSlider.addEventListener('change', () => {
            vscode.postMessage({ command: 'updateSetting', key: 'scale', value: parseFloat(scaleSlider.value) });
        });

        const lhSlider = document.getElementById('set-lh');
        const lhDisp = document.getElementById('lh-val');
        function commitTypographySettings() {
            vscode.postMessage({
                command: 'updateTypography',
                fontSizePx: previewState.fontSize,
                lineHeightRatio: previewState.lineHeight
            });
        }

        lhSlider.addEventListener('input', () => {
            previewState.lineHeight = parseFloat(lhSlider.value);
            updatePreviewAdjustControls();
            renderPages();
        });
        lhSlider.addEventListener('change', commitTypographySettings);

        const fsSlider = document.getElementById('set-fs');
        const fsDisp = document.getElementById('fs-val');
        fsSlider.addEventListener('input', () => {
            previewState.fontSize = parseFloat(fsSlider.value);
            updatePreviewAdjustControls();
            renderPages();
        });
        fsSlider.addEventListener('change', commitTypographySettings);

        window.addEventListener('message', event => {
            const message = event.data;
            if (!message || typeof message !== 'object') {
                return;
            }

            if (message.command === 'updateEditorSelection') {
                updateSelectionState(message.selection || {});
                renderEditorCursor();
            }
        });

        window.addEventListener('wheel', event => {
            if (!event.ctrlKey) {
                return;
            }
            event.preventDefault();
            const delta = event.deltaY < 0 ? 0.1 : -0.1;
            const nextZoom = clamp(Number((previewState.uiZoom + delta).toFixed(2)), 0.4, 2.5);
            if (nextZoom === previewState.uiZoom) {
                return;
            }
            previewState.uiZoom = nextZoom;
            persistPreviewState();
            applyPreviewZoom();
        }, { passive: false });

        applyPreviewMode();
        renderPages();
    </script>
</body>
</html>`;
}

function deactivate() {
    if (currentPanel) currentPanel.dispose();
}

module.exports = { activate, deactivate };
